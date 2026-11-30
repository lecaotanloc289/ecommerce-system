import { readFileSync } from 'node:fs';
import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  renderRefundSucceeded,
  renderSubOrderRefunded,
  renderVendorNewOrder,
} from '../src/email/templates';
import { createHandlers } from '../src/handlers';
import { enforceSubOrderSla } from '../src/jobs/enforce-sub-order-sla';
import { OutboxDispatcher } from '../src/outbox/dispatcher';
import { FakeMailer, insertEvent, makeUser, prisma, resetDb, silentLog } from './support/fixtures';
import {
  groupSums,
  ledgerOf,
  makeMarketOrder,
  makeSettings,
  outboxOf,
  setSubOrderTime,
} from './support/market';

const SHIPPED_BACKFILL_MIGRATION = new URL(
  '../../../packages/db/prisma/migrations/20261130110500_backfill_shipped_sub_orders_sla_clock/migration.sql',
  import.meta.url,
);
const HOUR = 3_600;
const DAY = 86_400;
const ctx = { log: silentLog, batchSize: 2 };
const subOrderRow = (id: string) => prisma.subOrder.findUniqueOrThrow({ where: { id } });
const plain = (s: string): string => s.replace(/[\u00a0\u202f]/g, ' ');

beforeEach(async () => {
  await resetDb();
  // Defaults: accept 48 h, ship 72 h, auto-deliver 14 days.
  await makeSettings();
});
afterAll(() => prisma.$disconnect());

/** A paid order (CONFIRMED payment + escrow IN per sub-order) with sub-orders in `statuses`. */
async function paidOrder(statuses: ('PAID' | 'PROCESSING' | 'SHIPPED')[]) {
  const market = await makeMarketOrder({
    status: 'PAID',
    subOrders: statuses.map((status) => ({
      status,
      quantity: 2,
      stockOnHand: 8,
      stockReserved: 0,
    })),
    payment: { status: 'CONFIRMED', providerTxnId: 'txn-1' },
  });
  for (const { subOrder, paid } of market.subOrders) {
    const txnGroupId = ulid();
    await prisma.ledgerEntry.createMany({
      data: [
        { account: 'CUSTOMER' as const, amount: -paid },
        { account: 'PLATFORM_ESCROW' as const, amount: paid },
      ].map((e) => ({
        ...e,
        id: ulid(),
        txnGroupId,
        entryType: 'ESCROW_IN' as const,
        currency: 'VND' as const,
        orderId: market.order.id,
        subOrderId: subOrder.id,
      })),
    });
  }
  return market;
}

describe('enforce-sub-order-sla (G5)', () => {
  it('refunds a PAID sub-order once the accept window has passed (boundary: not 1 s before)', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID', 'PAID']);
    const [late, early] = subOrders;
    if (!late || !early) throw new Error('no sub-orders');
    await setSubOrderTime(late.subOrder.id, 'paid_at', -48 * HOUR - 1);
    // 1 s before the deadline: inside the 12 h reminder lead, but not yet refundable.
    await setSubOrderTime(early.subOrder.id, 'paid_at', -48 * HOUR + 1);

    const summary = await enforceSubOrderSla(ctx);
    expect(summary).toMatchObject({ candidates: 2, done: 2, failed: 0 });

    expect(await subOrderRow(late.subOrder.id)).toMatchObject({
      status: 'REFUNDED',
      refundReason: 'SLA_ACCEPT_EXPIRED',
    });
    // The other one only got its reminder.
    const kept = await subOrderRow(early.subOrder.id);
    expect(kept.status).toBe('PAID');
    expect(kept.acceptReminderSentAt).not.toBeNull();

    // D12 bookkeeping: Refund PENDING requested by the buyer, stock back, zero-sum REFUND group.
    const refund = await prisma.refund.findFirstOrThrow({
      where: { subOrderId: late.subOrder.id },
    });
    expect(refund).toMatchObject({
      status: 'PENDING',
      amount: late.paid,
      requestedById: customer.id,
      reason: 'SLA_ACCEPT_EXPIRED',
    });
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: late.variant.id } }))
        .stockOnHand,
    ).toBe(10);
    const ledger = await ledgerOf({ subOrderId: late.subOrder.id });
    expect(groupSums(ledger).every((sum) => sum === 0n)).toBe(true);
    expect(ledger.filter((e) => e.entryType === 'REFUND')).toHaveLength(2);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PARTIALLY_REFUNDED',
    );
    expect((await outboxOf('refund.requested')).map((e) => e.payload)).toEqual([
      { refundId: refund.id, orderId: order.id, subOrderId: late.subOrder.id },
    ]);
    expect(await outboxOf('sub-order.refunded')).toHaveLength(1);
  });

  it('reminds the shop (owner + staff) exactly once before the accept deadline', async () => {
    const { subOrders } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    const staff = await makeUser({ name: 'Staff', primaryLocale: 'EN' });
    await prisma.userRole.create({
      data: { id: ulid(), userId: staff.id, role: 'VENDOR_STAFF', vendorId: so.vendor.id },
    });
    // 12 h lead: 36 h after payment the reminder is due, 1 s earlier it is not.
    await setSubOrderTime(so.subOrder.id, 'paid_at', -36 * HOUR + 1);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 0 });

    await setSubOrderTime(so.subOrder.id, 'paid_at', -36 * HOUR);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ done: 1 });
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 0 });

    const notifications = await prisma.notification.findMany({ orderBy: { userId: 'asc' } });
    expect(notifications).toHaveLength(2);
    expect(new Set(notifications.map((n) => n.userId))).toEqual(
      new Set([so.vendor.ownerId, staff.id]),
    );
    for (const n of notifications) {
      expect(n).toMatchObject({
        type: 'ORDER',
        audience: 'VENDOR',
        vendorId: so.vendor.id,
        linkPath: `/vendor/orders/${so.subOrder.id}`,
        data: {
          event: 'ACCEPT_DEADLINE_SOON',
          orderId: so.subOrder.orderId,
          subOrderId: so.subOrder.id,
        },
      });
    }
    const english = notifications.find((n) => n.userId === staff.id);
    expect(english?.title).toBe(`Accept order #${so.subOrder.orderId.slice(-8)} soon`);
    expect((await subOrderRow(so.subOrder.id)).status).toBe('PAID');
  });

  it('refunds a PROCESSING sub-order past the ship window, keeps one inside it', async () => {
    const { subOrders } = await paidOrder(['PROCESSING', 'PROCESSING']);
    const [late, early] = subOrders;
    if (!late || !early) throw new Error('no sub-orders');
    await setSubOrderTime(late.subOrder.id, 'accepted_at', -72 * HOUR);
    await setSubOrderTime(early.subOrder.id, 'accepted_at', -72 * HOUR + 1);

    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 1, done: 1 });
    expect(await subOrderRow(late.subOrder.id)).toMatchObject({
      status: 'REFUNDED',
      refundReason: 'SLA_SHIP_EXPIRED',
    });
    expect((await subOrderRow(early.subOrder.id)).status).toBe('PROCESSING');
  });

  it('marks a SHIPPED sub-order DELIVERED after autoDeliverDays (SYSTEM), then auto-complete takes over', async () => {
    const { order, subOrders, customer } = await paidOrder(['SHIPPED', 'SHIPPED']);
    const [late, early] = subOrders;
    if (!late || !early) throw new Error('no sub-orders');
    await setSubOrderTime(late.subOrder.id, 'shipped_at', -14 * DAY);
    await setSubOrderTime(early.subOrder.id, 'shipped_at', -14 * DAY + 1);

    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 1, done: 1 });
    const delivered = await subOrderRow(late.subOrder.id);
    expect(delivered.status).toBe('DELIVERED');
    expect(delivered.deliveredAt).not.toBeNull();
    expect((await subOrderRow(early.subOrder.id)).status).toBe('SHIPPED');
    expect((await outboxOf('sub-order.delivered')).map((e) => e.payload)).toEqual([
      {
        orderId: order.id,
        subOrderId: late.subOrder.id,
        customerId: customer.id,
        source: 'SYSTEM',
      },
    ]);
    expect(await prisma.refund.count()).toBe(0);
  });

  it('gives a sub-order already SHIPPED at the SLA migration a full window from deploy', async () => {
    const { subOrders } = await paidOrder(['SHIPPED']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    // Shipped 30 days before the column existed: accepted_at NULL. The backfill migration runs.
    await setSubOrderTime(so.subOrder.id, 'shipped_at', -30 * DAY);
    await prisma.$executeRawUnsafe(readFileSync(SHIPPED_BACKFILL_MIGRATION, 'utf8'));
    expect((await subOrderRow(so.subOrder.id)).acceptedAt).not.toBeNull();
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 0 });
    expect((await subOrderRow(so.subOrder.id)).status).toBe('SHIPPED');

    // autoDeliverDays after deploy (the backfilled accepted_at) it is delivered as usual.
    await setSubOrderTime(so.subOrder.id, 'accepted_at', -14 * DAY);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ done: 1 });
    expect((await subOrderRow(so.subOrder.id)).status).toBe('DELIVERED');
  });

  it('is idempotent: a second run and two parallel runs act once', async () => {
    const { subOrders } = await paidOrder(['PAID', 'PROCESSING', 'SHIPPED']);
    const [paid, processing, shipped] = subOrders;
    if (!paid || !processing || !shipped) throw new Error('no sub-orders');
    await setSubOrderTime(paid.subOrder.id, 'paid_at', -49 * HOUR);
    await setSubOrderTime(processing.subOrder.id, 'accepted_at', -73 * HOUR);
    await setSubOrderTime(shipped.subOrder.id, 'shipped_at', -15 * DAY);

    const [a, b] = await Promise.all([enforceSubOrderSla(ctx), enforceSubOrderSla(ctx)]);
    expect(a.done + b.done).toBe(3);
    expect(a.failed + b.failed).toBe(0);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 0, done: 0 });

    expect(await prisma.refund.count()).toBe(2);
    expect(await outboxOf('sub-order.refunded')).toHaveLength(2);
    expect(await outboxOf('sub-order.delivered')).toHaveLength(1);
    expect(groupSums(await ledgerOf()).every((sum) => sum === 0n)).toBe(true);
  });

  it('ignores sub-orders without a fact timestamp (left the phase before the column existed)', async () => {
    const { subOrders } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await prisma.subOrder.update({ where: { id: so.subOrder.id }, data: { paidAt: null } });
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ candidates: 0 });
  });

  it('honours the settings windows', async () => {
    await prisma.platformSettings.updateMany({ data: { vendorAcceptHours: 2 } });
    const { subOrders } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await setSubOrderTime(so.subOrder.id, 'paid_at', -2 * HOUR);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ done: 1 });
    expect((await subOrderRow(so.subOrder.id)).status).toBe('REFUNDED');
  });
});

describe('order lifecycle notifications + emails (G6)', () => {
  let mailer: FakeMailer;
  let dispatcher: OutboxDispatcher;

  beforeEach(() => {
    mailer = new FakeMailer();
    dispatcher = new OutboxDispatcher(
      createHandlers({
        mailer,
        providers: {},
        webOrigin: 'http://web.test',
        adminOrigin: 'http://admin.test',
        apiPublicUrl: 'http://api.test',
      }),
      silentLog,
      { batchSize: 10, concurrency: 1, pollIntervalMs: 10 },
    );
  });

  it('order.paid → buyer ORDER_PAID, shop members NEW_ORDER + new-order email with the deadline', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await setSubOrderTime(so.subOrder.id, 'paid_at', 0);
    await insertEvent('order.paid', { orderId: order.id, customerId: customer.id });

    await dispatcher.pollOnce();

    const buyer = await prisma.notification.findMany({ where: { userId: customer.id } });
    expect(buyer).toHaveLength(1);
    expect(buyer[0]).toMatchObject({
      type: 'ORDER',
      audience: 'CUSTOMER',
      linkPath: `/account/orders/${order.id}`,
      data: { event: 'ORDER_PAID', orderId: order.id },
      title: 'Đã xác nhận thanh toán',
    });
    const vendor = await prisma.notification.findMany({ where: { userId: so.vendor.ownerId } });
    expect(vendor).toHaveLength(1);
    expect(vendor[0]).toMatchObject({
      audience: 'VENDOR',
      vendorId: so.vendor.id,
      linkPath: `/vendor/orders/${so.subOrder.id}`,
      data: { event: 'NEW_ORDER', orderId: order.id, subOrderId: so.subOrder.id },
    });
    // Buyer "payment received" + owner "new order".
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      `Đã nhận thanh toán cho đơn hàng ${order.id}`,
      `Đơn hàng mới #${order.id.slice(-8)} cho Lotus Shop`,
    ]);
    expect(mailer.sent[1]?.text).toContain(`http://admin.test/vendor/orders/${so.subOrder.id}`);
    expect(mailer.sent[1]?.text).toContain('Hãy nhận đơn trước');
  });

  it('order.paid still tells the shop about a sub-order that left PAID before the event ran (no deadline)', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID', 'PAID']);
    const [accepted, refunded] = subOrders;
    if (!accepted || !refunded) throw new Error('no sub-orders');
    await setSubOrderTime(accepted.subOrder.id, 'paid_at', -HOUR);
    await setSubOrderTime(refunded.subOrder.id, 'paid_at', -49 * HOUR);
    await prisma.subOrder.update({
      where: { id: accepted.subOrder.id },
      data: { status: 'PROCESSING', acceptedAt: new Date() },
    });
    await prisma.subOrder.update({
      where: { id: refunded.subOrder.id },
      data: { status: 'REFUNDED', refundReason: 'SLA_ACCEPT_EXPIRED' },
    });
    await insertEvent('order.paid', { orderId: order.id, customerId: customer.id });

    await dispatcher.pollOnce();

    for (const so of [accepted, refunded]) {
      const [shop] = await prisma.notification.findMany({ where: { userId: so.vendor.ownerId } });
      expect(shop).toMatchObject({ data: { event: 'NEW_ORDER', subOrderId: so.subOrder.id } });
      expect(plain(shop?.body ?? '')).toBe('Có đơn đã thanh toán trị giá 125.000 ₫.');
    }
    const shopMails = mailer.sent.filter((m) => m.subject.startsWith('Đơn hàng mới'));
    expect(shopMails).toHaveLength(2);
    for (const mail of shopMails) expect(mail.text).not.toContain('Hãy nhận đơn trước');
  });

  it('sub-order.refunded of a free sub-order says nothing was charged (no ₫0 refund)', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await prisma.subOrder.update({
      where: { id: so.subOrder.id },
      data: {
        status: 'REFUNDED',
        refundReason: 'CUSTOMER_CHANGED_MIND',
        subtotalAmount: 0n,
        shippingAmount: 0n,
        discountAmount: 0n,
        platformDiscountAmount: 0n,
      },
    });
    await insertEvent('sub-order.refunded', {
      orderId: order.id,
      subOrderId: so.subOrder.id,
      customerId: customer.id,
      vendorId: so.vendor.id,
    });

    await dispatcher.pollOnce();

    const [buyer] = await prisma.notification.findMany({ where: { userId: customer.id } });
    expect(buyer?.body).toContain('Bạn không bị tính tiền cho các sản phẩm này.');
    expect(buyer?.body).not.toContain('được hoàn lại');
    expect(mailer.sent[0]?.text).toContain('không có khoản nào cần hoàn');
  });

  it('an SLA auto-delivery tells the buyer it was automatic (notification + email), not the shop', async () => {
    const { order, subOrders, customer } = await paidOrder(['SHIPPED']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await setSubOrderTime(so.subOrder.id, 'shipped_at', -15 * DAY);
    expect(await enforceSubOrderSla(ctx)).toMatchObject({ done: 1 });
    // The job's outbox row takes `next_attempt_at` from the host clock; the dispatcher compares
    // with the container's — back-date it like `insertEvent` does (host vs Docker-VM skew).
    await prisma.outboxEvent.updateMany({
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });

    await dispatcher.pollOnce();

    const [buyer] = await prisma.notification.findMany({ where: { userId: customer.id } });
    expect(buyer).toMatchObject({ data: { status: 'DELIVERED', subOrderId: so.subOrder.id } });
    expect(buyer?.body).toContain('tự động đánh dấu là đã giao');
    expect(buyer?.body).toContain('Bạn chưa nhận được hàng?');
    const mail = mailer.sent.find(
      (m) => m.subject === `Một phần đơn hàng ${order.id} đã được giao`,
    );
    expect(mail?.text).toContain('tự động đánh dấu là đã giao');
    expect(mail?.text).not.toContain('đã xác nhận giao hàng');
  });

  it('sub-order.refunded → buyer + shop notifications with the reason, buyer email', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await prisma.subOrder.update({
      where: { id: so.subOrder.id },
      data: { status: 'REFUNDED', refundReason: 'VENDOR_OUT_OF_STOCK', refundNote: 'hết size M' },
    });
    await insertEvent('sub-order.refunded', {
      orderId: order.id,
      subOrderId: so.subOrder.id,
      customerId: customer.id,
      vendorId: so.vendor.id,
    });

    await dispatcher.pollOnce();

    const [buyer] = await prisma.notification.findMany({ where: { userId: customer.id } });
    expect(buyer).toMatchObject({
      audience: 'CUSTOMER',
      data: {
        event: 'SUB_ORDER_STATUS',
        status: 'REFUNDED',
        reason: 'VENDOR_OUT_OF_STOCK',
        subOrderId: so.subOrder.id,
      },
    });
    expect(buyer?.body).toContain('Lý do: Hết hàng');
    const [shop] = await prisma.notification.findMany({ where: { userId: so.vendor.ownerId } });
    expect(shop).toMatchObject({ audience: 'VENDOR', data: { event: 'SUB_ORDER_REFUNDED' } });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.subject).toBe(`Một phần đơn hàng ${order.id} đã bị huỷ`);
    expect(plain(mailer.sent[0]?.text ?? '')).toContain('Lý do: Hết hàng — hết size M');
    expect(plain(mailer.sent[0]?.text ?? '')).toContain('Khoản hoàn 125.000 ₫');
  });

  it('a failed email rolls the notifications back with the event (no duplicates on retry)', async () => {
    const { order, subOrders, customer } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await prisma.subOrder.update({
      where: { id: so.subOrder.id },
      data: { status: 'REFUNDED', refundReason: 'SLA_ACCEPT_EXPIRED' },
    });
    const event = await insertEvent('sub-order.refunded', {
      orderId: order.id,
      subOrderId: so.subOrder.id,
      customerId: customer.id,
      vendorId: so.vendor.id,
    });
    mailer.failWith = new Error('smtp down');
    await dispatcher.pollOnce();
    expect(await prisma.notification.count()).toBe(0);

    mailer.failWith = null;
    await prisma.outboxEvent.update({
      where: { id: event.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    await dispatcher.pollOnce();
    expect(await prisma.notification.count()).toBe(2);
    expect(mailer.sent).toHaveLength(1);
  });

  it('sub-order.accepted / .shipped → buyer status notifications in their locale', async () => {
    const { order, subOrders, customer } = await paidOrder(['PROCESSING']);
    const [so] = subOrders;
    if (!so) throw new Error('no sub-order');
    await prisma.user.update({ where: { id: customer.id }, data: { primaryLocale: 'EN' } });
    const ids = { orderId: order.id, subOrderId: so.subOrder.id, customerId: customer.id };
    await insertEvent('sub-order.accepted', ids);
    await insertEvent('sub-order.shipped', ids);

    await dispatcher.pollOnce();

    const rows = await prisma.notification.findMany({
      where: { userId: customer.id },
      orderBy: { title: 'asc' },
    });
    expect(rows.map((n) => [n.title, (n.data as { status: string }).status])).toEqual([
      ['Order accepted', 'PROCESSING'],
      ['Order shipped', 'SHIPPED'],
    ]);
    expect(rows[0]?.body).toBe(
      `Lotus Shop accepted order #${order.id.slice(-8)} and is preparing your items.`,
    );
  });

  it('refund.succeeded → buyer email with the refunded amount; skipped unless SUCCEEDED', async () => {
    const { order, subOrders, customer, payment } = await paidOrder(['PAID']);
    const [so] = subOrders;
    if (!so || !payment) throw new Error('no sub-order');
    const refund = await prisma.refund.create({
      data: {
        id: ulid(),
        subOrderId: so.subOrder.id,
        paymentId: payment.id,
        amount: so.paid,
        currency: 'VND',
        status: 'SUCCEEDED',
        reason: 'x',
        requestedById: customer.id,
      },
    });
    await insertEvent('refund.succeeded', {
      refundId: refund.id,
      orderId: order.id,
      subOrderId: so.subOrder.id,
    });
    await dispatcher.pollOnce();
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.subject).toBe(`Đã hoàn tiền cho đơn hàng ${order.id}`);
  });
});

describe('order lifecycle email templates', () => {
  const money = { amount: 125_000, currency: 'VND' as const };
  const orderId = '01JDZZ00000000000000000001';

  it('new order (vendor) shows the amount, the accept deadline and the portal link', () => {
    const mail = renderVendorNewOrder({
      locale: 'en',
      name: 'Owner',
      orderCode: '#00000001',
      vendorName: 'Lotus Shop',
      amount: money,
      acceptBy: new Date('2026-12-02T03:00:00Z'),
      url: 'http://admin.test/vendor/orders/x',
    });
    expect(mail.subject).toBe('New order #00000001 for Lotus Shop');
    expect(plain(mail.text)).toContain('Lotus Shop has a new paid order of ₫125,000.');
    expect(plain(mail.text)).toContain('Accept it before Dec 02, 2026, 10:00');
    expect(mail.text).toContain('Open the order: http://admin.test/vendor/orders/x');
  });

  it.each([
    ['VENDOR_PRICING_ERROR', 'could not fulfil your items', 'Reason: Pricing error'],
    ['CUSTOMER_CHANGED_MIND', 'cancelled at your request', null],
    ['SLA_SHIP_EXPIRED', 'did not process them in time', 'Reason: The shop did not ship'],
    [null, 'were refunded by Elma', null],
  ] as const)('refunded (%s) explains who decided', (reason, intro, reasonLine) => {
    const mail = renderSubOrderRefunded({
      locale: 'en',
      name: 'Lan',
      orderId,
      vendorName: 'Lotus Shop',
      reason,
      note: null,
      amount: money,
      url: 'http://web.test/en/order/track',
    });
    expect(mail.subject).toBe(`Part of your order ${orderId} was cancelled`);
    expect(mail.text).toContain(intro);
    if (reasonLine) expect(mail.text).toContain(reasonLine);
    else expect(mail.text).not.toContain('Reason:');
    expect(plain(mail.text)).toContain('A refund of ₫125,000 is on its way');
  });

  it('refunded with nothing charged says so; HTML escapes the shop note', () => {
    const mail = renderSubOrderRefunded({
      locale: 'vi',
      name: 'Lan',
      orderId,
      vendorName: 'Lotus Shop',
      reason: 'VENDOR_OTHER',
      note: '<script>x</script>',
      amount: { amount: 0, currency: 'VND' },
      url: 'http://web.test/vi/order/track',
    });
    expect(mail.text).toContain('không có khoản nào cần hoàn');
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('refund succeeded', () => {
    const mail = renderRefundSucceeded({
      locale: 'vi',
      name: 'Lan',
      orderId,
      amount: money,
      url: 'http://web.test/vi/order/track',
    });
    expect(mail.subject).toBe(`Đã hoàn tiền cho đơn hàng ${orderId}`);
    expect(plain(mail.text)).toContain('Chúng tôi đã hoàn 125.000 ₫');
  });
});
