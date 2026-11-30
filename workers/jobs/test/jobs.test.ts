import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCompleteSubOrders, completeSubOrder } from '../src/jobs/auto-complete-sub-orders';
import { expireUnpaidOrders } from '../src/jobs/expire-unpaid-orders';
import { pruneOutbox } from '../src/jobs/outbox-retention';
import { releasePayout, releasePayouts } from '../src/jobs/release-payouts';
import type { JobSummary } from '../src/jobs/run';
import { DEAD_LETTER_AT } from '../src/outbox/dispatcher';
import { captureLog, insertEvent, prisma, resetDb, silentLog } from './support/fixtures';
import {
  DAY,
  groupSums,
  ledgerOf,
  makeMarketOrder,
  makeSettings,
  outboxOf,
  setSubOrderTime,
} from './support/market';

const ctx = { log: silentLog, batchSize: 2 };
const subOrderRow = (id: string) => prisma.subOrder.findUniqueOrThrow({ where: { id } });
const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await resetDb();
  await makeSettings({ holdPeriodDays: 7, refundWindowDays: 7 });
});
afterAll(() => prisma.$disconnect());

describe('expire-unpaid-orders', () => {
  it('cancels an overdue order exactly like cancelOrder (PAYMENT_EXPIRED)', async () => {
    const { order, subOrders, payment, customer } = await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: -60,
      subOrders: [
        { status: 'AWAITING_PAYMENT', quantity: 2, stockOnHand: 10, stockReserved: 3 },
        { status: 'AWAITING_PAYMENT', quantity: 1, stockOnHand: 5, stockReserved: 1 },
      ],
      payment: { status: 'PENDING' },
    });
    const coupon = await prisma.coupon.create({
      data: {
        id: ulid(),
        scope: 'PLATFORM',
        code: 'WELCOME10',
        discountType: 'PERCENT',
        discountValue: 1000n,
        startsAt: new Date('2026-01-01T00:00:00Z'),
        endsAt: new Date('2030-01-01T00:00:00Z'),
      },
    });
    await prisma.couponRedemption.create({
      data: {
        id: ulid(),
        couponId: coupon.id,
        userId: customer.id,
        orderId: order.id,
        discountAmount: 1000n,
        currency: 'VND',
      },
    });
    const fresh = await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: 600,
      subOrders: [{ status: 'AWAITING_PAYMENT' }],
    });

    const summary = await expireUnpaidOrders(ctx);

    expect(summary).toEqual({ candidates: 1, done: 1, skipped: 0, failed: 0 });
    expect((await orderRow(order.id)).status).toBe('CANCELLED');
    for (const { subOrder } of subOrders) {
      const row = await subOrderRow(subOrder.id);
      expect(row.status).toBe('CANCELLED');
      expect(row.cancelledAt).not.toBeNull();
    }
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: subOrders.map((s) => s.variant.id) } },
      orderBy: { stockOnHand: 'desc' },
    });
    expect(variants.map((v) => [v.stockOnHand, v.stockReserved])).toEqual([
      [10, 1],
      [5, 0],
    ]);
    expect(await prisma.couponRedemption.count({ where: { orderId: order.id } })).toBe(0);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: payment?.id ?? '' } })).status,
    ).toBe('FAILED');
    const events = await outboxOf('order.cancelled');
    expect(events.map((e) => e.payload)).toEqual([
      { orderId: order.id, customerId: customer.id, reason: 'PAYMENT_EXPIRED' },
    ]);
    expect((await orderRow(fresh.order.id)).status).toBe('AWAITING_PAYMENT');

    // Second run: nothing left to expire.
    expect(await expireUnpaidOrders(ctx)).toEqual({
      candidates: 0,
      done: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('an aborted run (shutdown) stops before touching the next row', async () => {
    const { order } = await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: -60,
      subOrders: [{ status: 'AWAITING_PAYMENT' }],
    });
    const stopped = new AbortController();
    stopped.abort();

    expect(await expireUnpaidOrders({ ...ctx, signal: stopped.signal })).toMatchObject({
      candidates: 0,
    });
    expect((await orderRow(order.id)).status).toBe('AWAITING_PAYMENT');
  });

  it('skips an overdue order whose sub-orders are no longer all unpaid', async () => {
    const { order } = await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: -60,
      subOrders: [{ status: 'AWAITING_PAYMENT' }, { status: 'PAID' }],
    });

    expect(await expireUnpaidOrders(ctx)).toMatchObject({ candidates: 1, skipped: 1, done: 0 });
    expect((await orderRow(order.id)).status).toBe('AWAITING_PAYMENT');
    expect(await outboxOf('order.cancelled')).toHaveLength(0);
  });

  it('two concurrent runs cancel once', async () => {
    await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: -60,
      subOrders: [{ status: 'AWAITING_PAYMENT', quantity: 2, stockReserved: 2 }],
    });

    const [a, b] = await Promise.all([expireUnpaidOrders(ctx), expireUnpaidOrders(ctx)]);

    expect(a.done + b.done).toBe(1);
    expect(await outboxOf('order.cancelled')).toHaveLength(1);
    expect((await prisma.productVariant.findFirstOrThrow()).stockReserved).toBe(0);
  });
});

describe('auto-complete-sub-orders', () => {
  it('completes DELIVERED sub-orders past the refund window and emits sub-order.completed', async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }, { status: 'DELIVERED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-1' },
    });
    const [due, notYet] = subOrders;
    if (!due || !notYet) throw new Error('fixture');
    await setSubOrderTime(due.subOrder.id, 'delivered_at', -7 * DAY - 3600);
    await setSubOrderTime(notYet.subOrder.id, 'delivered_at', -7 * DAY + 3600);

    expect(await autoCompleteSubOrders(ctx)).toMatchObject({ candidates: 1, done: 1 });

    const completed = await subOrderRow(due.subOrder.id);
    expect(completed.status).toBe('COMPLETED');
    expect(completed.completedAt).not.toBeNull();
    expect((await subOrderRow(notYet.subOrder.id)).status).toBe('DELIVERED');
    expect((await orderRow(order.id)).status).toBe('PAID'); // one sub-order still open
    expect((await outboxOf('sub-order.completed')).map((e) => e.payload)).toEqual([
      { orderId: order.id, subOrderId: due.subOrder.id, vendorId: due.vendor.id },
    ]);

    // Second sub-order completes → order COMPLETED.
    await setSubOrderTime(notYet.subOrder.id, 'delivered_at', -8 * DAY);
    await autoCompleteSubOrders(ctx);
    expect((await orderRow(order.id)).status).toBe('COMPLETED');
  });

  it('boundary: not due 1s before deliveredAt + refundWindowDays, due 1ms after (one DB clock)', async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }],
    });
    const id = subOrders[0]?.subOrder.id ?? '';
    // Inside one transaction `now()` is fixed, so the boundary is exact — no sleeps.
    const at = (offsetSeconds: number) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          UPDATE sub_orders
          SET delivered_at = (now() AT TIME ZONE 'UTC') - interval '7 days'
            + make_interval(secs => ${offsetSeconds}::float8)
          WHERE id = ${id}`;
        return completeSubOrder(tx, { id, orderId: order.id }, 7, silentLog);
      });

    expect(await at(1)).toBe('skipped');
    expect((await subOrderRow(id)).status).toBe('DELIVERED');
    // Not exactly 0: the column is timestamp(3) while now() has µs, so "now − 7 d" may be stored
    // rounded UP by < 0.5 ms; 1 ms past the window is the tightest representable "due".
    expect(await at(-0.001)).toBe('done');
    expect((await subOrderRow(id)).status).toBe('COMPLETED');
  });
});

describe('suspended vendors (defence in depth)', () => {
  const suspend = (vendorId: string) =>
    prisma.vendor.update({
      where: { id: vendorId },
      data: { status: 'SUSPENDED', suspendedReason: 'fraud review' },
    });
  const reactivate = (vendorId: string) =>
    prisma.vendor.update({
      where: { id: vendorId },
      data: { status: 'ACTIVE', suspendedReason: null },
    });
  const walletBalance = async (vendorId: string) =>
    (await prisma.wallet.findUniqueOrThrow({ where: { vendorId } })).balanceAmount;
  /** The per-run `warn` line: vendor ids and counts only. */
  const heldLine = (vendorId: string): unknown =>
    expect.objectContaining({
      level: 40,
      held: 1,
      vendors: [{ vendorId, vendorStatus: 'SUSPENDED', subOrders: 1 }],
    });
  /** The `warn` line of a row found held under the lock. */
  const heldUnderLockLine = (subOrderId: string, vendorId: string): unknown =>
    expect.objectContaining({ level: 40, subOrderId, vendorId, vendorStatus: 'SUSPENDED' });

  it("auto-complete leaves a suspended vendor's DELIVERED sub-orders refundable until reactivation", async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-s1' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await setSubOrderTime(only.subOrder.id, 'delivered_at', -8 * DAY);
    await suspend(only.vendor.id);
    const { log, lines } = captureLog();

    expect(await autoCompleteSubOrders({ ...ctx, log })).toMatchObject({
      candidates: 0,
      done: 0,
      held: 1,
    });
    expect(lines).toContainEqual(heldLine(only.vendor.id));
    // Re-check under the lock too (vendor suspended after the candidate scan).
    expect(
      await prisma.$transaction((tx) =>
        completeSubOrder(tx, { id: only.subOrder.id, orderId: order.id }, 7, log),
      ),
    ).toBe('skipped');
    expect(lines).toContainEqual(heldUnderLockLine(only.subOrder.id, only.vendor.id));
    expect(JSON.stringify(lines)).not.toContain('fraud review'); // no suspension reason in logs
    expect((await subOrderRow(only.subOrder.id)).status).toBe('DELIVERED');
    expect(await outboxOf('sub-order.completed')).toHaveLength(0);

    await reactivate(only.vendor.id);
    expect(await autoCompleteSubOrders(ctx)).toMatchObject({ candidates: 1, done: 1, held: 0 });
    expect((await subOrderRow(only.subOrder.id)).status).toBe('COMPLETED');
  });

  it("release-payouts holds a suspended vendor's payout (no ledger, no wallet credit) and pays after reactivation", async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'COMPLETED',
      subOrders: [{ status: 'COMPLETED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-s2' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await setSubOrderTime(only.subOrder.id, 'completed_at', -8 * DAY);
    await suspend(only.vendor.id);
    const { log, lines } = captureLog();

    expect(await releasePayouts({ ...ctx, log })).toMatchObject({
      candidates: 0,
      done: 0,
      held: 1,
    });
    expect(lines).toContainEqual(heldLine(only.vendor.id));
    expect(
      await prisma.$transaction((tx) =>
        releasePayout(tx, { id: only.subOrder.id, orderId: order.id }, 7, log),
      ),
    ).toBe('skipped');
    expect(lines).toContainEqual(heldUnderLockLine(only.subOrder.id, only.vendor.id));
    expect(JSON.stringify(lines)).not.toContain('fraud review'); // no suspension reason in logs
    expect((await subOrderRow(only.subOrder.id)).payoutReleasedAt).toBeNull();
    expect(await ledgerOf()).toHaveLength(0);
    expect(await outboxOf('payout.released')).toHaveLength(0);
    expect(await walletBalance(only.vendor.id)).toBe(0n);

    await reactivate(only.vendor.id);
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1, held: 0 });
    expect((await subOrderRow(only.subOrder.id)).payoutReleasedAt).not.toBeNull();
    expect(await walletBalance(only.vendor.id)).toBe(115_500n);
  });

  /**
   * A suspension as the platform runs it (`PlatformVendorsService.transition`: vendor row `FOR
   * UPDATE`, then the UPDATE), left uncommitted until `commit()`. `pid` = its backend.
   */
  async function suspensionInFlight(vendorId: string) {
    let commit = () => {};
    const committing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let locked: (pid: number) => void = () => {};
    let failed: (error: unknown) => void = () => {};
    const pid = new Promise<number>((resolve, reject) => {
      locked = resolve;
      failed = reject;
    });
    const done = prisma.$transaction(
      async (tx) => {
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.$queryRaw`SELECT status::text FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
        await tx.vendor.update({
          where: { id: vendorId },
          data: { status: 'SUSPENDED', suspendedReason: 'fraud review' },
        });
        locked(backend?.pid ?? -1);
        await committing;
      },
      { timeout: 30_000 },
    );
    done.catch(failed); // a transaction that fails before locking surfaces here, not as a hang
    return { pid: await pid, commit, done };
  }

  /** How many backends are waiting for a lock that backend `pid` holds. */
  async function waitingOn(pid: number): Promise<number> {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE ${pid}::int = ANY (pg_blocking_pids(pid))`;
    return row?.waiting ?? 0;
  }

  /**
   * Runs a job while a suspension of `vendorId` is in flight: the candidate scan cannot see the
   * uncommitted suspension, so the row is picked. Only once the job's transaction waits on the
   * suspension (the vendor row lock) is the suspension committed. Without that lock the job would
   * act on the vendor and never wait, and the `waitFor` fails.
   */
  async function runDuringSuspension(vendorId: string, job: () => Promise<JobSummary>) {
    const suspension = await suspensionInFlight(vendorId);
    const run = job();
    try {
      await vi.waitFor(async () => expect(await waitingOn(suspension.pid)).toBeGreaterThan(0), {
        timeout: 10_000,
        interval: 20,
      });
    } finally {
      suspension.commit();
      await suspension.done;
    }
    return run;
  }

  it('race closed: auto-complete waits for a suspension in flight and leaves the sub-order DELIVERED', async () => {
    const { subOrders } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-r1' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await setSubOrderTime(only.subOrder.id, 'delivered_at', -8 * DAY);

    expect(await runDuringSuspension(only.vendor.id, () => autoCompleteSubOrders(ctx))).toEqual({
      candidates: 1,
      done: 0,
      skipped: 1,
      failed: 0,
      held: 0,
    });
    expect((await subOrderRow(only.subOrder.id)).status).toBe('DELIVERED');
    expect(await outboxOf('sub-order.completed')).toHaveLength(0);
  });

  it('race closed: a payout waits for a suspension in flight and the money stays in escrow', async () => {
    const { subOrders } = await makeMarketOrder({
      status: 'COMPLETED',
      subOrders: [{ status: 'COMPLETED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-r2' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await setSubOrderTime(only.subOrder.id, 'completed_at', -8 * DAY);

    expect(await runDuringSuspension(only.vendor.id, () => releasePayouts(ctx))).toEqual({
      candidates: 1,
      done: 0,
      skipped: 1,
      failed: 0,
      held: 0,
    });
    expect((await subOrderRow(only.subOrder.id)).payoutReleasedAt).toBeNull();
    expect(await ledgerOf()).toHaveLength(0);
    expect(await outboxOf('payout.released')).toHaveLength(0);
    expect(await walletBalance(only.vendor.id)).toBe(0n);
  });

  it('a suspension that reaches the vendor row after a payout locked it waits for the payout to commit', async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'COMPLETED',
      subOrders: [{ status: 'COMPLETED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-r3' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await setSubOrderTime(only.subOrder.id, 'completed_at', -8 * DAY);

    let suspended: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(
      async (tx) => {
        const ref = { id: only.subOrder.id, orderId: order.id };
        expect(await releasePayout(tx, ref, 7, silentLog)).toBe('done');
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        // A plain status UPDATE (FOR NO KEY UPDATE) must wait too — FOR KEY SHARE would let it in.
        suspended = suspend(only.vendor.id).then(() => 'suspended');
        await vi.waitFor(
          async () => expect(await waitingOn(backend?.pid ?? -1)).toBeGreaterThan(0),
          { timeout: 10_000, interval: 20 },
        );
      },
      { timeout: 30_000 },
    );
    expect(await suspended).toBe('suspended');

    // Serialised: paid while the vendor was ACTIVE, suspended afterwards.
    expect((await subOrderRow(only.subOrder.id)).payoutReleasedAt).not.toBeNull();
    expect(await walletBalance(only.vendor.id)).toBe(115_500n);
    expect((await prisma.vendor.findUniqueOrThrow({ where: { id: only.vendor.id } })).status).toBe(
      'SUSPENDED',
    );
  });
});

describe('Zalo messages (roadmap D16)', () => {
  /** Opted-in order whose vendors all have an ACTIVE Zalo account. */
  async function optIn(orderId: string, vendorIds: string[]) {
    await prisma.order.update({ where: { id: orderId }, data: { zaloOptIn: true } });
    for (const vendorId of vendorIds) {
      await prisma.zaloAccount.create({
        data: {
          id: ulid(),
          vendorId,
          status: 'ACTIVE',
          zaloUid: `uid-${vendorId}`,
          credentials: 'v1.x.y.z',
        },
      });
    }
  }
  const zaloEvents = async (subOrderId: string) =>
    (await prisma.zaloMessage.findMany({ where: { subOrderId }, orderBy: { id: 'asc' } })).map(
      (m) => m.event,
    );

  it('payment expiry queues ORDER_CANCELLED for every sub-order', async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'AWAITING_PAYMENT',
      deadlineInSeconds: -60,
      subOrders: [{ status: 'AWAITING_PAYMENT' }, { status: 'AWAITING_PAYMENT' }],
      payment: { status: 'PENDING' },
    });
    await optIn(
      order.id,
      subOrders.map((s) => s.vendor.id),
    );

    await expireUnpaidOrders(ctx);

    for (const s of subOrders) expect(await zaloEvents(s.subOrder.id)).toEqual(['ORDER_CANCELLED']);
  });

  it('auto-complete queues ORDER_COMPLETED (+ the care message when enabled); no opt-in → nothing', async () => {
    const { order, subOrders } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-z' },
    });
    const [only] = subOrders;
    if (!only) throw new Error('fixture');
    await optIn(order.id, [only.vendor.id]);
    await prisma.zaloMessageTemplate.create({
      data: {
        id: ulid(),
        vendorId: only.vendor.id,
        event: 'AFTER_DELIVERY',
        body: 'Cảm ơn!',
        delayMinutes: 60,
      },
    });
    await setSubOrderTime(only.subOrder.id, 'delivered_at', -8 * DAY);

    await autoCompleteSubOrders(ctx);

    expect((await zaloEvents(only.subOrder.id)).sort()).toEqual([
      'AFTER_DELIVERY',
      'ORDER_COMPLETED',
    ]);

    const other = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'DELIVERED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-z2' },
    });
    const [plain] = other.subOrders;
    if (!plain) throw new Error('fixture');
    await setSubOrderTime(plain.subOrder.id, 'delivered_at', -8 * DAY);
    await autoCompleteSubOrders(ctx);
    expect(await zaloEvents(plain.subOrder.id)).toEqual([]);
  });
});

describe('release-payouts', () => {
  async function completedOrder(
    specs: Parameters<typeof makeMarketOrder>[0]['subOrders'],
    completedSecondsAgo = 8 * DAY,
  ) {
    const fixture = await makeMarketOrder({
      status: 'COMPLETED',
      subOrders: specs,
      payment: { status: 'CONFIRMED', providerTxnId: 'txn-1' },
    });
    for (const { subOrder } of fixture.subOrders) {
      await setSubOrderTime(subOrder.id, 'completed_at', -completedSecondsAgo);
    }
    return fixture;
  }

  async function expectBooksBalance() {
    const entries = await ledgerOf();
    for (const sum of groupSums(entries)) expect(sum).toBe(0n);
    for (const wallet of await prisma.wallet.findMany()) {
      const credited = entries
        .filter((e) => e.account === 'VENDOR_WALLET' && e.vendorId === wallet.vendorId)
        .reduce((s, e) => s + e.amount, 0n);
      expect(wallet.balanceAmount).toBe(credited);
    }
  }

  it('pays net into the wallet with the D7 ledger group and emits payout.released', async () => {
    const { order, subOrders } = await completedOrder([
      // paid = 100 000 + 30 000 − 5 000 − 20 000 = 105 000; net = 125 000 − 9 500 = 115 500;
      // revenue = 9 500 − 20 000 = −10 500 (platform coupon bigger than its commission).
      { status: 'COMPLETED', platformDiscount: 20_000n },
    ]);
    const { subOrder, vendor } = subOrders[0] ?? { subOrder: null, vendor: null };
    if (!subOrder || !vendor) throw new Error('fixture');

    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1 });

    expect((await subOrderRow(subOrder.id)).payoutReleasedAt).not.toBeNull();
    const entries = await ledgerOf({ subOrderId: subOrder.id });
    expect(
      entries
        .map((e) => [e.account, e.entryType, e.amount, e.vendorId, e.orderId])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['PLATFORM_ESCROW', 'PAYOUT_OUT', -105_000n, null, order.id],
      ['PLATFORM_REVENUE', 'PAYOUT_OUT', -10_500n, null, order.id],
      ['VENDOR_WALLET', 'PAYOUT_OUT', 115_500n, vendor.id, order.id],
    ]);
    expect(new Set(entries.map((e) => e.txnGroupId)).size).toBe(1);
    expect(
      (await prisma.wallet.findUniqueOrThrow({ where: { vendorId: vendor.id } })).balanceAmount,
    ).toBe(115_500n);
    expect((await outboxOf('payout.released')).map((e) => e.payload)).toEqual([
      { subOrderId: subOrder.id, vendorId: vendor.id },
    ]);
    await expectBooksBalance();
  });

  it('hold-period boundary: not paid 1s before completedAt + holdPeriodDays, paid 1s after', async () => {
    const { order, subOrders } = await completedOrder([{ status: 'COMPLETED' }]);
    const id = subOrders[0]?.subOrder.id ?? '';
    const at = (offsetSeconds: number) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          UPDATE sub_orders
          SET completed_at = (now() AT TIME ZONE 'UTC') - interval '7 days'
            + make_interval(secs => ${offsetSeconds}::float8)
          WHERE id = ${id}`;
        return releasePayout(tx, { id, orderId: order.id }, 7, silentLog);
      });

    expect(await at(1)).toBe('skipped'); // 7 days − 1 s ago
    expect((await subOrderRow(id)).payoutReleasedAt).toBeNull();
    expect(await ledgerOf()).toHaveLength(0);
    expect(await at(-1)).toBe('done'); // 7 days + 1 s ago
    expect((await subOrderRow(id)).payoutReleasedAt).not.toBeNull();
  });

  it('selects by the hold period (DB clock) and uses PlatformSettings', async () => {
    const { subOrders } = await completedOrder([{ status: 'COMPLETED' }], 6 * DAY);
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 0 });

    await prisma.platformSettings.updateMany({ data: { holdPeriodDays: 5 } });
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1 });
    expect((await subOrderRow(subOrders[0]?.subOrder.id ?? '')).payoutReleasedAt).not.toBeNull();
  });

  it('running twice, or two runs concurrently, pays each sub-order once', async () => {
    await completedOrder([{ status: 'COMPLETED' }, { status: 'COMPLETED' }]);
    await completedOrder([{ status: 'COMPLETED' }]);

    const [a, b] = await Promise.all([releasePayouts(ctx), releasePayouts(ctx)]);
    const again = await releasePayouts(ctx);

    expect(a.done + b.done).toBe(3);
    expect(a.failed + b.failed).toBe(0);
    expect(again).toMatchObject({ candidates: 0, done: 0 });
    expect(await outboxOf('payout.released')).toHaveLength(3);
    expect((await ledgerOf()).filter((e) => e.account === 'VENDOR_WALLET')).toHaveLength(3);
    for (const wallet of await prisma.wallet.findMany()) {
      expect(wallet.balanceAmount).toBe(115_500n);
    }
    await expectBooksBalance();
  });

  it('does not pay out a sub-order with a PENDING or SUCCEEDED refund (FAILED does not block)', async () => {
    const { subOrders, payment, customer } = await completedOrder([
      { status: 'COMPLETED' },
      { status: 'COMPLETED' },
      { status: 'COMPLETED' },
    ]);
    const refund = (subOrderId: string, status: 'PENDING' | 'SUCCEEDED' | 'FAILED') =>
      prisma.refund.create({
        data: {
          id: ulid(),
          subOrderId,
          paymentId: payment?.id ?? '',
          amount: 125_000n,
          currency: 'VND',
          status,
          reason: 'test',
          requestedById: customer.id,
        },
      });
    const [pending, succeeded, failed] = subOrders.map((s) => s.subOrder.id);
    await refund(pending ?? '', 'PENDING');
    await refund(succeeded ?? '', 'SUCCEEDED');
    await refund(failed ?? '', 'FAILED');

    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1 });
    expect((await subOrderRow(pending ?? '')).payoutReleasedAt).toBeNull();
    expect((await subOrderRow(succeeded ?? '')).payoutReleasedAt).toBeNull();
    expect((await subOrderRow(failed ?? '')).payoutReleasedAt).not.toBeNull();
  });

  it('skips (and logs) a wallet in another currency; never pays REFUNDED sub-orders', async () => {
    const { subOrders } = await completedOrder([
      { status: 'COMPLETED', walletCurrency: 'USD' },
      { status: 'REFUNDED' },
    ]);

    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, skipped: 1, done: 0 });
    for (const { subOrder } of subOrders) {
      expect((await subOrderRow(subOrder.id)).payoutReleasedAt).toBeNull();
    }
    expect(await ledgerOf()).toHaveLength(0);
    expect(await outboxOf('payout.released')).toHaveLength(0);
  });
});

describe('outbox-retention', () => {
  it('deletes processed rows older than N days, keeps recent, pending and dead-lettered ones', async () => {
    const old = new Date(Date.now() - 40 * DAY * 1000);
    const recent = new Date(Date.now() - 5 * DAY * 1000);
    const processedOld = await insertEvent('order.paid', {});
    const processedOld2 = await insertEvent('order.paid', {});
    const processedOld3 = await insertEvent('order.paid', {});
    const processedRecent = await insertEvent('order.paid', {});
    const deadLetter = await insertEvent('order.paid', {}, { createdAt: old });
    const pending = await insertEvent('order.paid', {}, { createdAt: old });
    await prisma.outboxEvent.updateMany({
      where: { id: { in: [processedOld.id, processedOld2.id, processedOld3.id] } },
      data: { processedAt: old },
    });
    await prisma.outboxEvent.update({
      where: { id: processedRecent.id },
      data: { processedAt: recent },
    });
    await prisma.outboxEvent.update({
      where: { id: deadLetter.id },
      data: { nextAttemptAt: DEAD_LETTER_AT, attempts: 10 },
    });

    // batchSize 2 → several DELETE rounds.
    expect(await pruneOutbox({ ...ctx, retentionDays: 30 })).toMatchObject({ done: 3 });

    const left = await prisma.outboxEvent.findMany({ select: { id: true } });
    expect(left.map((r) => r.id).sort()).toEqual(
      [processedRecent.id, deadLetter.id, pending.id].sort(),
    );
  });
});
