import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers';
import { releasePayout, releasePayouts } from '../src/jobs/release-payouts';
import { OutboxDispatcher } from '../src/outbox/dispatcher';
import { FakeMailer, insertEvent, makeUser, prisma, resetDb, silentLog } from './support/fixtures';
import {
  DAY,
  groupSums,
  ledgerOf,
  makeMarketOrder,
  makeSettings,
  outboxOf,
  setSubOrderTime,
  type SubOrderSpec,
} from './support/market';

// Tax withholding at payout (plan 2026-11-30 T11.1, decision G2) and the vendor emails of the
// withdrawal flow (G3).

const ctx = { log: silentLog, batchSize: 10 };
const plain = (s: string): string => s.replace(/[^\S\r\n]/g, ' ');

async function completedOrder(specs: SubOrderSpec[]) {
  const fixture = await makeMarketOrder({
    status: 'COMPLETED',
    subOrders: specs,
    payment: { status: 'CONFIRMED', providerTxnId: 'txn-1' },
  });
  for (const { subOrder } of fixture.subOrders) {
    await setSubOrderTime(subOrder.id, 'completed_at', -8 * DAY);
  }
  return fixture;
}

async function only<T>(promise: Promise<T[]>): Promise<T> {
  const [first, ...rest] = await promise;
  if (!first || rest.length > 0) throw new Error('expected exactly one row');
  return first;
}

const walletOf = async (vendorId: string) =>
  (await prisma.wallet.findUniqueOrThrow({ where: { vendorId } })).balanceAmount;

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

beforeEach(async () => {
  await resetDb();
  await makeSettings({ holdPeriodDays: 7, refundWindowDays: 7 });
});
afterAll(() => prisma.$disconnect());

describe('release-payouts: tax withholding (G2)', () => {
  it('HOUSEHOLD: withholds 1% VAT + 0.5% PIT of subtotal − vendor discount in its own group', async () => {
    // net = 100 000 + 30 000 − 5 000 − 9 500 = 115 500; base = 100 000 − 5 000 = 95 000;
    // VAT 950 + PIT 475 = 1 425 → wallet 114 075 (shipping is not taxed).
    const { order, subOrders } = await completedOrder([
      { status: 'COMPLETED', taxpayerType: 'HOUSEHOLD' },
    ]);
    const { subOrder, vendor } = subOrders[0] ?? { subOrder: null, vendor: null };
    if (!subOrder || !vendor) throw new Error('fixture');

    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1 });

    const entries = await ledgerOf({ subOrderId: subOrder.id });
    const tax = entries.filter((e) => e.entryType === 'TAX_WITHHOLDING');
    const payout = entries.filter((e) => e.entryType === 'PAYOUT_OUT');
    expect(payout.find((e) => e.account === 'VENDOR_WALLET')?.amount).toBe(115_500n);
    expect(
      tax
        .map((e) => [e.account, e.amount, e.vendorId, e.orderId])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['TAX_PAYABLE', 1_425n, vendor.id, order.id],
      ['VENDOR_WALLET', -1_425n, vendor.id, order.id],
    ]);
    expect(new Set(tax.map((e) => e.txnGroupId)).size).toBe(1);
    expect(tax[0]?.txnGroupId).not.toBe(payout[0]?.txnGroupId);

    const record = await only(prisma.vendorTaxWithholding.findMany());
    expect(record).toMatchObject({
      vendorId: vendor.id,
      subOrderId: subOrder.id,
      taxpayerType: 'HOUSEHOLD',
      currency: 'VND',
      baseAmount: 95_000n,
      vatBps: 100,
      pitBps: 50,
      vatAmount: 950n,
      pitAmount: 475n,
      txnGroupId: tax[0]?.txnGroupId,
    });
    const released = await prisma.subOrder.findUniqueOrThrow({ where: { id: subOrder.id } });
    expect(record.createdAt).toEqual(released.payoutReleasedAt);
    expect(await walletOf(vendor.id)).toBe(114_075n);
    expect(await outboxOf('payout.released')).toHaveLength(1);
    await expectBooksBalance();
  });

  it('rounds each tax half-even and applies the rates set at payout time (INDIVIDUAL)', async () => {
    const small = (subtotal: bigint): SubOrderSpec => ({
      status: 'COMPLETED',
      taxpayerType: 'INDIVIDUAL',
      subtotal,
      shipping: 0n,
      discount: 0n,
      commission: 0n,
    });
    // default 1% + 0.5% on base 150: VAT 1.5 → 2 (tie to even), PIT 0.75 → 1 → wallet 147
    const a = await completedOrder([small(150n)]);
    expect(await releasePayouts(ctx)).toMatchObject({ done: 1 });
    expect(
      await prisma.vendorTaxWithholding.findUniqueOrThrow({
        where: { subOrderId: a.subOrders[0]?.subOrder.id ?? '' },
      }),
    ).toMatchObject({ baseAmount: 150n, vatBps: 100, pitBps: 50, vatAmount: 2n, pitAmount: 1n });
    expect(await walletOf(a.subOrders[0]?.vendor.id ?? '')).toBe(147n);

    // 2% + 1% on base 250: VAT 5, PIT 2.5 → 2 (tie to even) → wallet 243
    await prisma.platformSettings.updateMany({
      data: { vatWithholdBps: 200, pitWithholdBps: 100 },
    });
    const b = await completedOrder([small(250n)]);
    expect(await releasePayouts(ctx)).toMatchObject({ done: 1 });
    expect(
      await prisma.vendorTaxWithholding.findUniqueOrThrow({
        where: { subOrderId: b.subOrders[0]?.subOrder.id ?? '' },
      }),
    ).toMatchObject({ baseAmount: 250n, vatBps: 200, pitBps: 100, vatAmount: 5n, pitAmount: 2n });
    expect(await walletOf(b.subOrders[0]?.vendor.id ?? '')).toBe(243n);
    await expectBooksBalance();
  });

  it('COMPANY: nothing withheld, no record, wallet = net', async () => {
    const { subOrders } = await completedOrder([{ status: 'COMPLETED', taxpayerType: 'COMPANY' }]);
    expect(await releasePayouts(ctx)).toMatchObject({ done: 1 });
    expect(await prisma.vendorTaxWithholding.count()).toBe(0);
    expect((await ledgerOf()).filter((e) => e.entryType === 'TAX_WITHHOLDING')).toHaveLength(0);
    expect(await walletOf(subOrders[0]?.vendor.id ?? '')).toBe(115_500n);
  });

  it('taxpayer type not confirmed (NULL): payout held untaxed and unpaid until an admin sets it', async () => {
    const { order, subOrders } = await completedOrder([
      { status: 'COMPLETED', taxpayerType: null },
    ]);
    const { subOrder, vendor } = subOrders[0] ?? { subOrder: null, vendor: null };
    if (!subOrder || !vendor) throw new Error('fixture');

    // Not even a candidate (no hourly retry noise) …
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 0, done: 0 });
    // … and refused under the lock too (type cleared between the scan and the lock).
    expect(
      await prisma.$transaction((tx) =>
        releasePayout(tx, { id: subOrder.id, orderId: order.id }, 7, silentLog),
      ),
    ).toBe('skipped');
    expect(
      (await prisma.subOrder.findUniqueOrThrow({ where: { id: subOrder.id } })).payoutReleasedAt,
    ).toBeNull();
    expect(await ledgerOf()).toHaveLength(0);
    expect(await prisma.vendorTaxWithholding.count()).toBe(0);
    expect(await walletOf(vendor.id)).toBe(0n);

    // Admin confirms COMPANY → the next run pays the full net, nothing withheld.
    await prisma.vendor.update({ where: { id: vendor.id }, data: { taxpayerType: 'COMPANY' } });
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, done: 1 });
    expect(await prisma.vendorTaxWithholding.count()).toBe(0);
    expect(await walletOf(vendor.id)).toBe(115_500n);
    await expectBooksBalance();
  });

  it('tax rounding to 0 still records the revenue, without a ledger group', async () => {
    const { subOrders } = await completedOrder([
      {
        status: 'COMPLETED',
        taxpayerType: 'HOUSEHOLD',
        subtotal: 49n,
        shipping: 0n,
        discount: 0n,
        commission: 0n,
      },
    ]);
    expect(await releasePayouts(ctx)).toMatchObject({ done: 1 });
    expect(await only(prisma.vendorTaxWithholding.findMany())).toMatchObject({
      baseAmount: 49n,
      vatAmount: 0n,
      pitAmount: 0n,
      txnGroupId: null,
    });
    expect((await ledgerOf()).filter((e) => e.entryType === 'TAX_WITHHOLDING')).toHaveLength(0);
    expect(await walletOf(subOrders[0]?.vendor.id ?? '')).toBe(49n);
    await expectBooksBalance();
  });

  it('tax above the net skips the row and writes nothing (stays in escrow)', async () => {
    // net = 100 000 − 99 000 = 1 000 < tax 1 500
    const { subOrders } = await completedOrder([
      {
        status: 'COMPLETED',
        taxpayerType: 'HOUSEHOLD',
        subtotal: 100_000n,
        shipping: 0n,
        discount: 0n,
        commission: 99_000n,
      },
    ]);
    expect(await releasePayouts(ctx)).toMatchObject({ candidates: 1, skipped: 1, done: 0 });
    const so = await prisma.subOrder.findUniqueOrThrow({
      where: { id: subOrders[0]?.subOrder.id ?? '' },
    });
    expect(so.payoutReleasedAt).toBeNull();
    expect(await ledgerOf()).toHaveLength(0);
    expect(await prisma.vendorTaxWithholding.count()).toBe(0);
    expect(await walletOf(subOrders[0]?.vendor.id ?? '')).toBe(0n);
  });

  it('two concurrent runs withhold once per sub-order', async () => {
    await completedOrder([
      { status: 'COMPLETED', taxpayerType: 'HOUSEHOLD' },
      { status: 'COMPLETED', taxpayerType: 'INDIVIDUAL' },
    ]);
    const [a, b] = await Promise.all([releasePayouts(ctx), releasePayouts(ctx)]);
    expect(a.done + b.done).toBe(2);
    expect(await prisma.vendorTaxWithholding.count()).toBe(2);
    expect((await ledgerOf()).filter((e) => e.entryType === 'TAX_WITHHOLDING')).toHaveLength(4);
    for (const wallet of await prisma.wallet.findMany())
      expect(wallet.balanceAmount).toBe(114_075n);
    await expectBooksBalance();
  });
});

describe('vendor emails: payout with tax, withdrawal paid / rejected', () => {
  const mailer = new FakeMailer();
  const dispatcher = new OutboxDispatcher(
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
  beforeEach(() => {
    mailer.sent.length = 0;
  });

  it('payout.released shows what the wallet gained and the tax withheld', async () => {
    const { subOrders } = await completedOrder([
      { status: 'COMPLETED', taxpayerType: 'HOUSEHOLD' },
    ]);
    const vendor = subOrders[0]?.vendor;
    if (!vendor) throw new Error('fixture');
    await prisma.user.update({
      where: { id: vendor.ownerId },
      data: { email: 'owner@example.com', primaryLocale: 'EN' },
    });
    await releasePayouts(ctx);
    await prisma.outboxEvent.updateMany({
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });

    await dispatcher.pollOnce();

    const mail = mailer.sent.find((m) => m.to === 'owner@example.com');
    expect(plain(mail?.text ?? '')).toContain('₫114,075 for order');
    expect(plain(mail?.text ?? '')).toContain(
      'Tax withheld and paid to the tax authority on your behalf: ₫1,425 (of a ₫115,500 payout).',
    );
  });

  async function withdrawal(status: 'PAID' | 'REJECTED' | 'REQUESTED', email = 'shop@example.com') {
    const owner = await makeUser({ email, primaryLocale: 'VI' });
    const vendorId = ulid();
    await prisma.vendor.create({
      data: {
        id: vendorId,
        ownerId: owner.id,
        slug: `shop-${vendorId.toLowerCase()}`,
        displayName: 'Lotus Shop',
        status: 'ACTIVE',
      },
    });
    return prisma.vendorWithdrawal.create({
      data: {
        id: ulid(),
        vendorId,
        status,
        amount: 250_000n,
        currency: 'VND',
        bankName: 'Vietcombank',
        bankAccountNumber: '0011000123456',
        bankAccountHolder: 'NGUYEN LAN',
        requestedById: owner.id,
        transferReference: status === 'PAID' ? 'FT26113000123' : null,
        rejectReason: status === 'REJECTED' ? 'Tên chủ tài khoản không khớp' : null,
      },
    });
  }

  it('vendor.withdrawal.paid → owner email with the masked account and transfer reference', async () => {
    const row = await withdrawal('PAID');
    await insertEvent('vendor.withdrawal.paid', { withdrawalId: row.id, vendorId: row.vendorId });
    await dispatcher.pollOnce();
    const [mail] = mailer.sent;
    expect(mail?.to).toBe('shop@example.com');
    expect(plain(mail?.subject ?? '')).toBe('Yêu cầu rút 250.000 ₫ đã được chi');
    expect(plain(mail?.text ?? '')).toContain('tài khoản *********3456 tại Vietcombank');
    expect(mail?.text).not.toContain('0011000123456');
    expect(mail?.text).toContain('Mã giao dịch chuyển khoản: FT26113000123.');
    expect(mail?.text).toContain('http://admin.test/vendor/wallet');
  });

  it('vendor.withdrawal.rejected → owner email with the reason; wrong vendor dead-letters', async () => {
    const row = await withdrawal('REJECTED');
    const ok = await insertEvent('vendor.withdrawal.rejected', {
      withdrawalId: row.id,
      vendorId: row.vendorId,
    });
    const wrong = await insertEvent('vendor.withdrawal.rejected', {
      withdrawalId: row.id,
      vendorId: ulid(),
    });
    await dispatcher.pollOnce();
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.text).toContain('Lý do: Tên chủ tài khoản không khớp');
    expect(
      (await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ok.id } })).processedAt,
    ).not.toBeNull();
    const dead = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: wrong.id } });
    expect(dead.processedAt).toBeNull();
    expect(dead.lastError).toContain('not found');
  });

  it('withdrawal paid / rejected also leave a PAYOUT in-app notification for the owner', async () => {
    const paid = await withdrawal('PAID');
    await insertEvent('vendor.withdrawal.paid', { withdrawalId: paid.id, vendorId: paid.vendorId });
    await dispatcher.pollOnce();
    const vendor = await prisma.vendor.findUniqueOrThrow({ where: { id: paid.vendorId } });
    const [note] = await prisma.notification.findMany({ where: { userId: vendor.ownerId } });
    expect(note).toMatchObject({
      type: 'PAYOUT',
      audience: 'VENDOR',
      vendorId: paid.vendorId,
      linkPath: '/vendor/wallet',
      title: 'Đã chi tiền rút',
      data: { event: 'WITHDRAWAL_PAID', withdrawalId: paid.id },
    });
    expect(note?.body).toContain('250.000');
    expect(note?.body).not.toContain('0011000123456');

    const rejected = await withdrawal('REJECTED', 'other-shop@example.com');
    await insertEvent('vendor.withdrawal.rejected', {
      withdrawalId: rejected.id,
      vendorId: rejected.vendorId,
    });
    await dispatcher.pollOnce();
    const rejectedVendor = await prisma.vendor.findUniqueOrThrow({
      where: { id: rejected.vendorId },
    });
    const notes = await prisma.notification.findMany({ where: { userId: rejectedVendor.ownerId } });
    expect(notes).toHaveLength(1);
    expect(notes[0]?.data).toEqual({ event: 'WITHDRAWAL_REJECTED', withdrawalId: rejected.id });
  });

  it('an event whose withdrawal is not in that state sends nothing', async () => {
    const row = await withdrawal('REQUESTED');
    const event = await insertEvent('vendor.withdrawal.paid', {
      withdrawalId: row.id,
      vendorId: row.vendorId,
    });
    await dispatcher.pollOnce();
    expect(mailer.sent).toHaveLength(0);
    expect(
      (await prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).processedAt,
    ).not.toBeNull();
  });
});
