import { describe, expect, it } from 'vitest';
import {
  SLA_ACCEPT_REMINDER_LEAD_HOURS,
  acceptReminderAt,
  acceptReminderLeadHours,
  subOrderSlaDeadline,
} from '../src/orders';
import {
  NotificationAudienceQuerySchema,
  NotificationListQuerySchema,
  NotificationSchema,
} from '../src/schemas/notification';
import { SubOrderCancelSchema, SubOrderRejectSchema } from '../src/schemas/order';
import {
  OUTBOX_EVENT_SCHEMAS,
  RefundSucceededEventSchema,
  SubOrderAcceptedEventSchema,
  SubOrderDeliveredEventSchema,
  SubOrderRefundedEventSchema,
} from '../src/schemas/outbox';
import { ulid } from './fixtures';

const settings = { vendorAcceptHours: 48, vendorShipHours: 72, autoDeliverDays: 14 };
const t0 = new Date('2026-11-30T00:00:00.000Z');
const facts = { paidAt: t0, acceptedAt: t0, shippedAt: t0 };

describe('sub-order SLA deadlines (G5)', () => {
  it('derives the deadline of the current phase from its fact timestamp', () => {
    expect(subOrderSlaDeadline({ ...facts, status: 'PAID' }, settings)).toEqual({
      kind: 'ACCEPT',
      dueAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(subOrderSlaDeadline({ ...facts, status: 'PROCESSING' }, settings)).toEqual({
      kind: 'SHIP',
      dueAt: new Date('2026-12-03T00:00:00.000Z'),
    });
    expect(subOrderSlaDeadline({ ...facts, status: 'SHIPPED' }, settings)).toEqual({
      kind: 'AUTO_DELIVER',
      dueAt: new Date('2026-12-14T00:00:00.000Z'),
    });
  });

  it('starts the auto-deliver window at acceptedAt when it is later (rows SHIPPED before the SLA migration)', () => {
    // The migration backfills acceptedAt = deploy time on SHIPPED rows: a parcel shipped 30 days
    // before deploy gets a full window from deploy, not an instant auto-delivery.
    const shippedAt = new Date('2026-10-31T00:00:00.000Z');
    expect(
      subOrderSlaDeadline({ ...facts, status: 'SHIPPED', shippedAt, acceptedAt: t0 }, settings),
    ).toEqual({ kind: 'AUTO_DELIVER', dueAt: new Date('2026-12-14T00:00:00.000Z') });
    // Normal flow (accepted before shipping) and a missing acceptedAt keep shippedAt.
    for (const acceptedAt of [new Date('2026-10-30T00:00:00.000Z'), null]) {
      expect(
        subOrderSlaDeadline({ ...facts, status: 'SHIPPED', shippedAt, acceptedAt }, settings),
      ).toEqual({ kind: 'AUTO_DELIVER', dueAt: new Date('2026-11-14T00:00:00.000Z') });
    }
  });

  it('has no deadline for other statuses or a missing fact timestamp', () => {
    for (const status of [
      'AWAITING_PAYMENT',
      'DELIVERED',
      'COMPLETED',
      'REFUNDED',
      'CANCELLED',
    ] as const) {
      expect(subOrderSlaDeadline({ ...facts, status }, settings)).toBeNull();
    }
    expect(subOrderSlaDeadline({ ...facts, status: 'PAID', paidAt: null }, settings)).toBeNull();
    expect(
      subOrderSlaDeadline({ ...facts, status: 'PROCESSING', acceptedAt: null }, settings),
    ).toBeNull();
    expect(
      subOrderSlaDeadline({ ...facts, status: 'SHIPPED', shippedAt: null }, settings),
    ).toBeNull();
  });

  it('reminds 12 h before the accept deadline, or halfway through a short window', () => {
    expect(acceptReminderLeadHours(48)).toBe(SLA_ACCEPT_REMINDER_LEAD_HOURS);
    expect(acceptReminderAt(t0, 48)).toEqual(new Date('2026-12-01T12:00:00.000Z'));
    expect(acceptReminderLeadHours(6)).toBe(3);
    expect(acceptReminderAt(t0, 6)).toEqual(new Date('2026-11-30T03:00:00.000Z'));
  });
});

describe('reject / cancel bodies', () => {
  it('reject takes a vendor reason; OTHER needs a note', () => {
    expect(SubOrderRejectSchema.safeParse({ reason: 'VENDOR_OUT_OF_STOCK' }).success).toBe(true);
    expect(
      SubOrderRejectSchema.parse({ reason: 'VENDOR_PRICING_ERROR', note: '  sai giá  ' }).note,
    ).toBe('sai giá');
    expect(SubOrderRejectSchema.safeParse({ reason: 'VENDOR_OTHER' }).success).toBe(false);
    expect(SubOrderRejectSchema.safeParse({ reason: 'VENDOR_OTHER', note: '   ' }).success).toBe(
      false,
    );
    expect(SubOrderRejectSchema.safeParse({ reason: 'VENDOR_OTHER', note: 'x' }).success).toBe(
      true,
    );
    expect(SubOrderRejectSchema.safeParse({ reason: 'CUSTOMER_CHANGED_MIND' }).success).toBe(false);
    expect(SubOrderRejectSchema.safeParse({ reason: 'SLA_ACCEPT_EXPIRED' }).success).toBe(false);
    expect(
      SubOrderRejectSchema.safeParse({ reason: 'VENDOR_OUT_OF_STOCK', note: 'x'.repeat(501) })
        .success,
    ).toBe(false);
  });

  it('cancel takes a customer reason; OTHER needs a note', () => {
    expect(SubOrderCancelSchema.safeParse({ reason: 'CUSTOMER_CHANGED_MIND' }).success).toBe(true);
    expect(SubOrderCancelSchema.safeParse({ reason: 'CUSTOMER_OTHER' }).success).toBe(false);
    expect(SubOrderCancelSchema.safeParse({ reason: 'VENDOR_OUT_OF_STOCK' }).success).toBe(false);
    expect(SubOrderCancelSchema.safeParse({}).success).toBe(false);
  });
});

describe('typed notifications (G6)', () => {
  const base = {
    id: ulid(1),
    type: 'ORDER',
    audience: 'VENDOR',
    vendorId: ulid(2),
    title: 't',
    body: 'b',
    linkPath: '/vendor/orders/x',
    data: { event: 'NEW_ORDER', orderId: ulid(3), subOrderId: ulid(4) },
    readAt: null,
    createdAt: '2026-11-30T00:00:00.000Z',
  };

  it('carries type, audience and structured data', () => {
    expect(NotificationSchema.safeParse(base).success).toBe(true);
    expect(NotificationSchema.safeParse({ ...base, data: null, type: 'CRM' }).success).toBe(true);
    expect(NotificationSchema.safeParse({ ...base, type: 'MARKETING' }).success).toBe(false);
    expect(NotificationSchema.safeParse({ ...base, audience: 'ADMIN' }).success).toBe(false);
    expect(
      NotificationSchema.safeParse({ ...base, data: { ...base.data, event: 'NOPE' } }).success,
    ).toBe(false);
  });

  it('PAYOUT notifications carry the withdrawal id (T11.1)', () => {
    const payout = {
      ...base,
      type: 'PAYOUT',
      audience: 'VENDOR',
      data: { event: 'WITHDRAWAL_PAID', withdrawalId: ulid(9) },
    };
    expect(NotificationSchema.safeParse(payout).success).toBe(true);
    expect(
      NotificationSchema.safeParse({
        ...payout,
        data: { event: 'WITHDRAWAL_REJECTED', withdrawalId: 'not-a-ulid' },
      }).success,
    ).toBe(false);
  });

  it('audience query is optional', () => {
    expect(NotificationAudienceQuerySchema.parse({})).toEqual({});
    expect(NotificationListQuerySchema.parse({ audience: 'CUSTOMER' }).audience).toBe('CUSTOMER');
    expect(NotificationListQuerySchema.safeParse({ audience: 'x' }).success).toBe(false);
  });
});

describe('order lifecycle outbox payloads', () => {
  it('are registered and carry ids only', () => {
    const ids = { orderId: ulid(1), subOrderId: ulid(2) };
    expect(SubOrderAcceptedEventSchema.safeParse({ ...ids, customerId: ulid(3) }).success).toBe(
      true,
    );
    expect(
      SubOrderRefundedEventSchema.safeParse({ ...ids, customerId: ulid(3), vendorId: ulid(4) })
        .success,
    ).toBe(true);
    expect(SubOrderRefundedEventSchema.safeParse(ids).success).toBe(false);
    expect(
      RefundSucceededEventSchema.safeParse({ refundId: ulid(5), ...ids, subOrderId: null }).success,
    ).toBe(true);
    expect(OUTBOX_EVENT_SCHEMAS['sub-order.accepted']).toBe(SubOrderAcceptedEventSchema);
    expect(OUTBOX_EVENT_SCHEMAS['sub-order.refunded']).toBe(SubOrderRefundedEventSchema);
    expect(OUTBOX_EVENT_SCHEMAS['refund.succeeded']).toBe(RefundSucceededEventSchema);
  });

  it('sub-order.delivered names who delivered it; rows without source parse as VENDOR', () => {
    const ids = { orderId: ulid(1), subOrderId: ulid(2), customerId: ulid(3) };
    expect(SubOrderDeliveredEventSchema.parse(ids).source).toBe('VENDOR');
    expect(SubOrderDeliveredEventSchema.parse({ ...ids, source: 'SYSTEM' }).source).toBe('SYSTEM');
    expect(SubOrderDeliveredEventSchema.safeParse({ ...ids, source: 'CARRIER' }).success).toBe(
      false,
    );
  });
});
