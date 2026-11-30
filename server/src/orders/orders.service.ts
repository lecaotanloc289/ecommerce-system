import { Injectable } from '@nestjs/common';
import {
  DomainError,
  ORDER_AGGREGATE_TYPE,
  type Order,
  type OrderSummaryPage,
  OrderSummaryPageSchema,
  type PageQuery,
  type PaymentRetry,
  type PaymentSession,
  PaymentRequestedEventSchema,
  type SubOrderCancel,
  providerSupportsCurrency,
} from '@repo/core';
import { refundSubOrderInTx } from '@repo/db';
import { ulid } from 'ulid';
import { cursorPageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';
import {
  isUniqueViolation,
  REFUND_TX_TIMEOUT_MS,
  refundReasonText,
} from '../refunds/refunds.service';
import { cancelOrder } from './order-cancellation';
import { transitionSubOrder } from './sub-order-transition';
import {
  ORDER_DETAIL_ARGS,
  ORDER_SUMMARY_ARGS,
  toOrder,
  toOrderSummary,
  toPaymentSession,
} from './order-view';

/**
 * A PENDING attempt whose session the worker has not created after this long counts as stuck and
 * may be retried (clients stop polling after 30s). Operational timeout, not a business tunable.
 */
export const SESSION_CREATION_TIMEOUT_MS = 2 * 60_000;

/** `ready: false` =the latest attempt is PENDING and the worker has not created its session yet (→ 202). */
export interface PaymentSessionView {
  session: PaymentSession;
  ready: boolean;
}

/**
 * Customer side of orders: history, detail, payment session polling, cancel, payment retry.
 * Every query is scoped by `customerId = req.user.id`; another user's order is 404, never 403.
 */
@Injectable()
export class OrdersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, query: PageQuery): Promise<OrderSummaryPage> {
    const args = cursorPageArgs(query, 'desc');
    const rows = await this.prisma.client.order.findMany({
      ...args,
      where: { customerId: userId, ...args.where },
      ...ORDER_SUMMARY_ARGS,
    });
    const page = toPage(rows, query);
    return OrderSummaryPageSchema.parse({
      items: page.items.map(toOrderSummary),
      nextCursor: page.nextCursor,
    });
  }

  async get(userId: string, orderId: string): Promise<Order> {
    const row = await this.prisma.client.order.findFirst({
      where: { id: orderId, customerId: userId },
      include: {
        ...ORDER_DETAIL_ARGS.include,
        customer: { select: { primaryLocale: true } },
      },
    });
    if (!row) throw new DomainError('order.error.not-found');
    return toOrder(row, row.customer.primaryLocale);
  }

  /** Session of the latest payment attempt (clients poll this after checkout, roadmap D2). */
  async getPaymentSession(userId: string, orderId: string): Promise<PaymentSessionView> {
    const payment = await this.prisma.client.payment.findFirst({
      where: { orderId, order: { customerId: userId } },
      orderBy: { attemptNo: 'desc' },
      select: { status: true, redirectUrl: true, expiresAt: true },
    });
    if (!payment) throw new DomainError('order.error.not-found');
    return {
      session: toPaymentSession(payment),
      ready: !(payment.status === 'PENDING' && payment.redirectUrl === null),
    };
  }

  /** Customer cancel: only while every sub-order is AWAITING_PAYMENT (see `cancelOrder`). */
  async cancel(userId: string, orderId: string): Promise<Order> {
    await this.prisma.client.$transaction(async (tx) => {
      const owned = await tx.order.findFirst({
        where: { id: orderId, customerId: userId },
        select: { id: true },
      });
      if (!owned) throw new DomainError('order.error.not-found');
      const result = await cancelOrder(tx, orderId, 'CUSTOMER');
      if (result === 'not-found') throw new DomainError('order.error.not-found');
      if (result === 'not-cancellable') {
        throw new DomainError('order.error.invalid-status-transition');
      }
    });
    return this.get(userId, orderId);
  }

  /**
   * Customer confirms receipt: sub-order SHIPPED | DELIVERED → COMPLETED (`deliveredAt` filled if
   * still null, `completedAt` = now), order status re-derived, outbox `sub-order.completed`
   * (see `transitionSubOrder`). Another user's order → 404 `order.error.not-found`; a sub-order of
   * another order → 404 `sub-order.error.not-found`; any other status → 409.
   */
  async confirmReceived(userId: string, orderId: string, subOrderId: string): Promise<Order> {
    await this.prisma.client.$transaction(async (tx) => {
      const owned = await tx.order.findFirst({
        where: { id: orderId, customerId: userId },
        select: { id: true },
      });
      if (!owned) throw new DomainError('order.error.not-found');
      const so = await tx.subOrder.findFirst({
        where: { id: subOrderId, orderId },
        select: { vendorId: true },
      });
      if (!so) throw new DomainError('sub-order.error.not-found');
      await transitionSubOrder(
        tx,
        { subOrderId, orderId, vendorId: so.vendorId, customerId: userId },
        { to: 'COMPLETED', actor: 'CUSTOMER' },
      );
    });
    return this.get(userId, orderId);
  }

  /**
   * Buyer cancels a paid sub-order the shop has not accepted yet (G5): PAID → REFUNDED, the whole
   * sub-order through the shared D12 refund (`refundSubOrderInTx`, actor CUSTOMER — the state
   * machine allows only PAID; stock back, ledger escrow → customer, outbox `refund.requested` +
   * `sub-order.refunded`). Another user's order → 404 `order.error.not-found`; a sub-order of
   * another order → 404 `sub-order.error.not-found`; any other status → 409.
   */
  async cancelSubOrder(
    userId: string,
    orderId: string,
    subOrderId: string,
    body: SubOrderCancel,
  ): Promise<Order> {
    try {
      await this.prisma.client.$transaction(
        async (tx) => {
          const owned = await tx.order.findFirst({
            where: { id: orderId, customerId: userId },
            select: { id: true },
          });
          if (!owned) throw new DomainError('order.error.not-found');
          const so = await tx.subOrder.findFirst({
            where: { id: subOrderId, orderId },
            select: { id: true },
          });
          if (!so) throw new DomainError('sub-order.error.not-found');
          await refundSubOrderInTx(tx, {
            subOrderId,
            actor: 'CUSTOMER',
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
          subOrderId,
          reason: 'refund-exists',
        });
      }
      throw error;
    }
    return this.get(userId, orderId);
  }

  /**
   * New payment attempt (`attemptNo + 1`, PENDING, no session) + outbox `payment.requested`.
   * Allowed while the order is AWAITING_PAYMENT, its `paymentDeadlineAt` has not passed and the
   * latest attempt is FAILED, PENDING past its `expiresAt`, or PENDING still without a session
   * `SESSION_CREATION_TIMEOUT_MS` after it was created (that attempt is marked FAILED first, so at
   * most one attempt is ever PENDING). The provider must support the order currency. The order
   * row is locked, so concurrent retries and
   * a concurrent cancel serialise; `(order_id, attempt_no)` is unique as a backstop.
   * `clientIp` (`clientIp()`) is stored on the new attempt for VNPay `vnp_IpAddr`.
   */
  async retryPayment(
    userId: string,
    orderId: string,
    input: PaymentRetry,
    clientIp: string,
  ): Promise<PaymentSession> {
    return this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM orders WHERE id = ${orderId} AND customer_id = ${userId} FOR UPDATE`;
      if (locked.length === 0) throw new DomainError('order.error.not-found');

      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: {
          status: true,
          currency: true,
          grandTotalAmount: true,
          paymentDeadlineAt: true,
          payments: { orderBy: { attemptNo: 'desc' }, take: 1 },
        },
      });
      const now = new Date();
      if (order.status !== 'AWAITING_PAYMENT') {
        throw new DomainError('order.error.invalid-status-transition');
      }
      if (order.paymentDeadlineAt !== null && order.paymentDeadlineAt <= now) {
        throw new DomainError('payment.error.retry-not-allowed', { reason: 'deadline-passed' });
      }
      const latest = order.payments[0];
      if (!latest) throw new Error(`order ${orderId} has no payment attempt`);
      if (latest.status === 'PENDING') {
        const expired = latest.expiresAt !== null && latest.expiresAt < now;
        // The worker never produced a session (provider outage, dead-lettered event).
        const stuck =
          latest.redirectUrl === null &&
          latest.createdAt.getTime() + SESSION_CREATION_TIMEOUT_MS < now.getTime();
        if (!expired && !stuck) {
          throw new DomainError('payment.error.retry-not-allowed', { reason: 'payment-pending' });
        }
        await tx.payment.updateMany({
          where: { id: latest.id, status: 'PENDING' },
          data: { status: 'FAILED' },
        });
      } else if (latest.status !== 'FAILED') {
        throw new DomainError('order.error.invalid-status-transition');
      }

      const provider = input.provider ?? latest.provider;
      if (!providerSupportsCurrency(provider, order.currency)) {
        throw new DomainError('payment.error.provider-currency-unsupported', {
          provider,
          currency: order.currency,
        });
      }
      const attemptNo = latest.attemptNo + 1;
      const payment = await tx.payment.create({
        data: {
          id: ulid(),
          orderId,
          provider,
          status: 'PENDING',
          attemptNo,
          amount: order.grandTotalAmount,
          currency: order.currency,
          clientIp,
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: ulid(),
          aggregateType: ORDER_AGGREGATE_TYPE,
          aggregateId: orderId,
          eventType: 'payment.requested',
          payload: PaymentRequestedEventSchema.parse({
            orderId,
            paymentId: payment.id,
            provider,
            attemptNo,
          }),
        },
      });
      return toPaymentSession(payment);
    });
  }
}
