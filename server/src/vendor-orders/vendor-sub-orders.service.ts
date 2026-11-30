import { Injectable } from '@nestjs/common';
import {
  DomainError,
  Money,
  type SubOrderReject,
  type SubOrderShip,
  type SubOrderSlaSettings,
  subOrderSlaDeadline,
  type VendorSubOrder,
  type VendorSubOrderPage,
  VendorSubOrderPageSchema,
  type VendorSubOrderQuery,
  VendorSubOrderSchema,
  VendorSubOrderStatusSchema,
} from '@repo/core';
import { refundSubOrderInTx, toMoney } from '@repo/db';
import { cursorPageArgs, toPage } from '../common/pagination';
import { SUB_ORDER_DETAIL_ARGS, type SubOrderDetailRow, toSubOrder } from '../orders/order-view';
import { type FulfilmentTarget, transitionSubOrder } from '../orders/sub-order-transition';
import { PrismaService } from '../prisma/prisma.service';
import {
  isUniqueViolation,
  REFUND_TX_TIMEOUT_MS,
  refundReasonText,
} from '../refunds/refunds.service';

/** Sub-orders a vendor may see: paid ones only (unpaid / cancelled-unpaid are 404 / absent). */
const VISIBLE_STATUSES = VendorSubOrderStatusSchema.options;

/**
 * Owning vendor's view: customer view + commission snapshot + `net` (D7) + the deadline of the
 * current phase (G5, from the `PlatformSettings` SLA windows).
 */
export function toVendorSubOrder(row: SubOrderDetailRow, sla: SubOrderSlaSettings): VendorSubOrder {
  const money = (amount: bigint) => toMoney(amount, row.currency);
  const commission = money(row.commissionAmount);
  // net_i (D7) = subtotal + shipping − vendorDiscount − commission (platform coupons are platform-funded)
  const net = Money.subtract(
    Money.subtract(
      Money.add(money(row.subtotalAmount), money(row.shippingAmount)),
      money(row.discountAmount),
    ),
    commission,
  );
  const deadline = subOrderSlaDeadline(row, sla);
  return VendorSubOrderSchema.parse({
    ...toSubOrder(row),
    commission,
    net,
    slaDeadline: deadline && { kind: deadline.kind, dueAt: deadline.dueAt.toISOString() },
  });
}

/**
 * Vendor fulfilment (T3.3): the vendor's sub-orders and the PAID → PROCESSING → SHIPPED →
 * DELIVERED moves. Every query is scoped by the `vendorId` from `req.user`; another vendor's
 * sub-order is 404 `sub-order.error.not-found`.
 */
@Injectable()
export class VendorSubOrdersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(vendorId: string, query: VendorSubOrderQuery): Promise<VendorSubOrderPage> {
    const args = cursorPageArgs(query, 'desc');
    const rows = await this.prisma.client.subOrder.findMany({
      ...args,
      where: { vendorId, status: query.status ?? { in: VISIBLE_STATUSES }, ...args.where },
      ...SUB_ORDER_DETAIL_ARGS,
    });
    const page = toPage(rows, query);
    const sla = await this.slaSettings();
    return VendorSubOrderPageSchema.parse({
      items: page.items.map((row) => toVendorSubOrder(row, sla)),
      nextCursor: page.nextCursor,
    });
  }

  async get(vendorId: string, id: string): Promise<VendorSubOrder> {
    const row = await this.prisma.client.subOrder.findFirst({
      where: { id, vendorId, status: { in: VISIBLE_STATUSES } },
      ...SUB_ORDER_DETAIL_ARGS,
    });
    if (!row) throw new DomainError('sub-order.error.not-found');
    return toVendorSubOrder(row, await this.slaSettings());
  }

  /** PAID → PROCESSING. */
  accept(vendorId: string, id: string): Promise<VendorSubOrder> {
    return this.move(vendorId, id, { to: 'PROCESSING', actor: 'VENDOR' });
  }

  /** PROCESSING → SHIPPED with carrier + tracking number (`shippedAt` = now). */
  ship(vendorId: string, id: string, ship: SubOrderShip): Promise<VendorSubOrder> {
    return this.move(vendorId, id, { to: 'SHIPPED', actor: 'VENDOR', ship });
  }

  /** SHIPPED → DELIVERED (`deliveredAt` = now). */
  deliver(vendorId: string, id: string): Promise<VendorSubOrder> {
    return this.move(vendorId, id, { to: 'DELIVERED', actor: 'VENDOR' });
  }

  /**
   * Reject (G5): PAID / PROCESSING → REFUNDED, the whole sub-order through the shared D12 refund
   * (`refundSubOrderInTx`, actor VENDOR — re-checks the shop is ACTIVE and the status under the
   * order lock; stock back; ledger escrow → customer; outbox `refund.requested` +
   * `sub-order.refunded`). `requestedById` = the member who rejected.
   */
  async reject(
    vendorId: string,
    userId: string,
    id: string,
    body: SubOrderReject,
  ): Promise<VendorSubOrder> {
    try {
      await this.prisma.client.$transaction(
        async (tx) => {
          const so = await tx.subOrder.findFirst({
            where: { id, vendorId, status: { in: VISIBLE_STATUSES } },
            select: { id: true },
          });
          if (!so) throw new DomainError('sub-order.error.not-found');
          await refundSubOrderInTx(tx, {
            subOrderId: id,
            actor: 'VENDOR',
            requestedById: userId,
            reason: refundReasonText(body.reason, body.note),
            refundReason: body.reason,
            refundNote: body.note ?? null,
            now: new Date(),
          });
        },
        { timeout: REFUND_TX_TIMEOUT_MS },
      );
    } catch (error) {
      // Backstop of `refunds_sub_order_id_active_key` (the order lock already serialises).
      if (isUniqueViolation(error)) {
        throw new DomainError('refund.error.not-refundable', {
          subOrderId: id,
          reason: 'refund-exists',
        });
      }
      throw error;
    }
    return this.get(vendorId, id);
  }

  /** The SLA windows (oldest settings row, like every reader); missing row → 500. */
  private async slaSettings(): Promise<SubOrderSlaSettings> {
    const settings = await this.prisma.client.platformSettings.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { vendorAcceptHours: true, vendorShipHours: true, autoDeliverDays: true },
    });
    if (!settings) throw new DomainError('common.error.internal', { reason: 'settings-missing' });
    return settings;
  }

  private async move(
    vendorId: string,
    id: string,
    target: FulfilmentTarget,
  ): Promise<VendorSubOrder> {
    await this.prisma.client.$transaction(async (tx) => {
      const so = await tx.subOrder.findFirst({
        where: { id, vendorId, status: { in: VISIBLE_STATUSES } },
        select: { orderId: true, order: { select: { customerId: true } } },
      });
      if (!so) throw new DomainError('sub-order.error.not-found');
      await transitionSubOrder(
        tx,
        { subOrderId: id, orderId: so.orderId, vendorId, customerId: so.order.customerId },
        target,
      );
    });
    return this.get(vendorId, id);
  }
}
