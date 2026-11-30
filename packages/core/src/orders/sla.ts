import type { SubOrderRefundReason, SubOrderStatus } from '../enums';

// Sub-order deadlines (plan 2026-11-30 G5). The windows are `PlatformSettings` tunables; the
// deadline is always derived from the fact timestamps (`paidAt`, `acceptedAt`, `shippedAt`), so a
// changed setting moves every open deadline (like `refundWindowDays` / `holdPeriodDays`).

/** `PlatformSettings` windows that drive the SLA job and the vendor countdown. */
export interface SubOrderSlaSettings {
  /** PAID → must be accepted within this many hours of `paidAt` (default 48). */
  vendorAcceptHours: number;
  /** PROCESSING → must be shipped within this many hours of `acceptedAt` (default 72). */
  vendorShipHours: number;
  /**
   * SHIPPED → marked DELIVERED by the system this many days after `shippedAt` (default 14; from
   * `acceptedAt` when later — only rows already SHIPPED at the SLA migration).
   */
  autoDeliverDays: number;
}

/** What happens at the deadline: refund (ACCEPT / SHIP) or auto-deliver. */
export const SUB_ORDER_SLA_KINDS = ['ACCEPT', 'SHIP', 'AUTO_DELIVER'] as const;
export type SubOrderSlaKind = (typeof SUB_ORDER_SLA_KINDS)[number];

export interface SubOrderSlaDeadline {
  kind: SubOrderSlaKind;
  dueAt: Date;
}

/** The fact timestamps of a sub-order the deadlines are measured from. */
export interface SubOrderSlaFacts {
  status: SubOrderStatus;
  paidAt: Date | null;
  acceptedAt: Date | null;
  shippedAt: Date | null;
}

/**
 * The vendor reminder goes out this long before the accept deadline — or halfway through the
 * window when the window is shorter than twice this lead (an operational constant, not a tunable).
 */
export const SLA_ACCEPT_REMINDER_LEAD_HOURS = 12;

const HOUR_MS = 3_600_000;

/** Refund reason the SLA job writes for an expired deadline of `kind` (AUTO_DELIVER refunds nothing). */
export const SLA_REFUND_REASON: Readonly<Record<'ACCEPT' | 'SHIP', SubOrderRefundReason>> = {
  ACCEPT: 'SLA_ACCEPT_EXPIRED',
  SHIP: 'SLA_SHIP_EXPIRED',
};

/**
 * The deadline of the sub-order's current phase, or null when it has none (any other status, or
 * the fact timestamp is missing — sub-orders that left the phase before the column existed).
 */
export function subOrderSlaDeadline(
  so: SubOrderSlaFacts,
  settings: SubOrderSlaSettings,
): SubOrderSlaDeadline | null {
  switch (so.status) {
    case 'PAID':
      return so.paidAt === null
        ? null
        : { kind: 'ACCEPT', dueAt: addHours(so.paidAt, settings.vendorAcceptHours) };
    case 'PROCESSING':
      return so.acceptedAt === null
        ? null
        : { kind: 'SHIP', dueAt: addHours(so.acceptedAt, settings.vendorShipHours) };
    case 'SHIPPED':
      return so.shippedAt === null
        ? null
        : {
            kind: 'AUTO_DELIVER',
            dueAt: addHours(
              autoDeliverFrom(so.shippedAt, so.acceptedAt),
              settings.autoDeliverDays * 24,
            ),
          };
    default:
      return null;
  }
}

/** Lead of the one-time accept reminder for a window of `vendorAcceptHours`, in hours. */
export function acceptReminderLeadHours(vendorAcceptHours: number): number {
  return Math.min(SLA_ACCEPT_REMINDER_LEAD_HOURS, vendorAcceptHours / 2);
}

/** When the one-time "accept soon" reminder is due for a sub-order paid at `paidAt`. */
export function acceptReminderAt(paidAt: Date, vendorAcceptHours: number): Date {
  return addHours(paidAt, vendorAcceptHours - acceptReminderLeadHours(vendorAcceptHours));
}

/**
 * Start of the auto-deliver window: `shippedAt`, or `acceptedAt` when that is later. A sub-order
 * accepted after the SLA migration always has `acceptedAt <= shippedAt`; a sub-order already SHIPPED
 * at the migration got `acceptedAt` = the migration time, so its window starts at deploy instead of
 * expiring at once (the job uses the same `GREATEST(shipped_at, accepted_at)`).
 */
function autoDeliverFrom(shippedAt: Date, acceptedAt: Date | null): Date {
  return acceptedAt !== null && acceptedAt > shippedAt ? acceptedAt : shippedAt;
}

function addHours(at: Date, hours: number): Date {
  return new Date(at.getTime() + hours * HOUR_MS);
}
