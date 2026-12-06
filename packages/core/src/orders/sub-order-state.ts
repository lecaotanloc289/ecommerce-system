import { type SubOrderStatus, SubOrderStatusSchema } from '../enums';
import { DomainError } from '../errors';

/**
 * Who moves a sub-order (roadmap D11):
 * - `CUSTOMER` — the buyer (cancel unpaid, cancel a paid sub-order not yet accepted, confirm received)
 * - `VENDOR`   — owner/staff of the sub-order's vendor (accept, reject, ship, deliver)
 * - `PLATFORM` — platform admin (refund, T3.5)
 * - `SYSTEM`   — webhook / jobs (payment confirmed, payment expired, SLA refund / auto-deliver,
 *                auto-complete)
 */
export const SUB_ORDER_ACTORS = ['CUSTOMER', 'VENDOR', 'PLATFORM', 'SYSTEM'] as const;
export type SubOrderActor = (typeof SUB_ORDER_ACTORS)[number];

/** One allowed edge of the sub-order lifecycle and the actors allowed to take it. */
export interface SubOrderTransition {
  readonly to: SubOrderStatus;
  readonly actors: readonly SubOrderActor[];
}

/**
 * The sub-order state machine (D11) — the ONE place that says which status change is legal.
 * COMPLETED, REFUNDED and CANCELLED are terminal. REFUNDED is reachable from PAID..DELIVERED only
 * (whether the payout already happened is the refund service's check, not a status).
 *
 * Plan 2026-11-30 G5 (orders never get stuck): the shop rejects a PAID / PROCESSING sub-order and
 * the buyer cancels a PAID one (both → REFUNDED, whole sub-order, D12); the SLA job refunds a
 * sub-order not accepted / not shipped in time (SYSTEM) and marks a SHIPPED one DELIVERED after
 * `autoDeliverDays` (SYSTEM).
 */
export const SUB_ORDER_TRANSITIONS: Readonly<
  Record<SubOrderStatus, readonly SubOrderTransition[]>
> = {
  AWAITING_PAYMENT: [
    { to: 'PAID', actors: ['SYSTEM'] },
    { to: 'CANCELLED', actors: ['CUSTOMER', 'SYSTEM'] },
  ],
  PAID: [
    { to: 'PROCESSING', actors: ['VENDOR'] },
    { to: 'REFUNDED', actors: ['PLATFORM', 'VENDOR', 'CUSTOMER', 'SYSTEM'] },
  ],
  PROCESSING: [
    { to: 'SHIPPED', actors: ['VENDOR'] },
    { to: 'REFUNDED', actors: ['PLATFORM', 'VENDOR', 'SYSTEM'] },
  ],
  SHIPPED: [
    { to: 'DELIVERED', actors: ['VENDOR', 'SYSTEM'] },
    { to: 'COMPLETED', actors: ['CUSTOMER'] },
    { to: 'REFUNDED', actors: ['PLATFORM'] },
  ],
  DELIVERED: [
    { to: 'COMPLETED', actors: ['CUSTOMER', 'SYSTEM'] },
    { to: 'REFUNDED', actors: ['PLATFORM'] },
  ],
  COMPLETED: [],
  REFUNDED: [],
  CANCELLED: [],
};

/** May `actor` move a sub-order from `from` to `to`? Same-status "transitions" are never allowed. */
export function canTransition(
  from: SubOrderStatus,
  to: SubOrderStatus,
  actor: SubOrderActor,
): boolean {
  return SUB_ORDER_TRANSITIONS[from].some((t) => t.to === to && t.actors.includes(actor));
}

/** Throws `order.error.invalid-status-transition` (409) unless `canTransition`. */
export function assertTransition(
  from: SubOrderStatus,
  to: SubOrderStatus,
  actor: SubOrderActor,
): void {
  if (!canTransition(from, to, actor)) {
    throw new DomainError('order.error.invalid-status-transition', { from, to });
  }
}

/** Statuses from which `actor` may move a sub-order to `to` (e.g. COMPLETED by CUSTOMER → SHIPPED, DELIVERED). */
export function transitionSources(to: SubOrderStatus, actor: SubOrderActor): SubOrderStatus[] {
  return SubOrderStatusSchema.options.filter((from) => canTransition(from, to, actor));
}
