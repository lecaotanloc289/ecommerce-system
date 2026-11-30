import { monotonicFactory } from 'ulid';
import { IDEMPOTENT_REPLAYED_HEADER } from '../../src/common/idempotency/idempotency.interceptor';
import {
  type TestApp,
  createTestApp,
  makePlatformSettings,
  makeUser,
  makeVendor,
} from '../support';

// Vendor withdrawals, payout bank accounts, taxpayer type and the tax-withholding report
// (plan 2026-11-30 T11.1, decisions G2 / G3).

const ulid = monotonicFactory();

interface ErrorBody {
  errorCode: string;
  params: Record<string, unknown>;
}

interface WithdrawalBody {
  id: string;
  vendorId: string;
  status: string;
  amount: { amount: number; currency: string };
  bankAccountNumberMasked: string;
  rejectReason: string | null;
  transferReference: string | null;
}

type User = Awaited<ReturnType<typeof makeUser>>;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH';

describe('vendor withdrawals + tax withholding (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db);
  });

  const call = async (
    user: User,
    method: Method,
    url: string,
    payload?: object,
    key: string | null = ulid(),
  ) =>
    t.app.inject({
      method,
      url: `/v1${url}`,
      headers: {
        ...(await t.authHeader(user)),
        ...(key !== null && method !== 'GET' ? { 'idempotency-key': key } : {}),
      },
      ...(payload !== undefined ? { payload } : {}),
    });

  /** Wallet balance seeded through a zero-sum ADJUSTMENT group, so the books stay consistent. */
  async function shop(
    options: { balance?: number; bank?: 'none' | 'unverified' | 'verified' } = {},
  ) {
    const made = await makeVendor(t.db, { displayName: 'Lotus Shop' });
    const balance = options.balance ?? 500_000;
    if (balance > 0) {
      const txnGroupId = ulid();
      await t.db.ledgerEntry.createMany({
        data: [
          {
            id: ulid(),
            txnGroupId,
            account: 'VENDOR_WALLET',
            entryType: 'ADJUSTMENT',
            amount: BigInt(balance),
            currency: 'VND',
            vendorId: made.vendor.id,
          },
          {
            id: ulid(),
            txnGroupId,
            account: 'PLATFORM_ESCROW',
            entryType: 'ADJUSTMENT',
            amount: BigInt(-balance),
            currency: 'VND',
          },
        ],
      });
      await t.db.wallet.update({
        where: { id: made.wallet.id },
        data: { balanceAmount: BigInt(balance) },
      });
    }
    const bank = options.bank ?? 'verified';
    if (bank !== 'none') {
      await t.db.vendorBankAccount.create({
        data: {
          vendorId: made.vendor.id,
          bankName: 'Vietcombank',
          accountNumber: '0011000123456',
          accountHolder: 'NGUYEN VAN A',
          verifiedAt: bank === 'verified' ? new Date() : null,
        },
      });
    }
    return made;
  }

  const admin = () => makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
  const walletBalance = async (vendorId: string) =>
    (await t.db.wallet.findUniqueOrThrow({ where: { vendorId } })).balanceAmount;
  const vnd = (amount: number) => ({ amount: { amount, currency: 'VND' } });

  async function expectBooksBalance(vendorId: string) {
    const entries = await t.db.ledgerEntry.findMany();
    const groups = new Map<string, bigint>();
    for (const e of entries) groups.set(e.txnGroupId, (groups.get(e.txnGroupId) ?? 0n) + e.amount);
    for (const sum of groups.values()) expect(sum).toBe(0n);
    const wallet = entries
      .filter((e) => e.account === 'VENDOR_WALLET' && e.vendorId === vendorId)
      .reduce((s, e) => s + e.amount, 0n);
    expect(await walletBalance(vendorId)).toBe(wallet);
  }

  describe('withdrawal lifecycle', () => {
    it('request → approve → mark paid: wallet debited once, zero-sum groups, outbox email', async () => {
      const { vendor, owner } = await shop();
      const res = await call(owner, 'POST', '/vendor/withdrawals', vnd(200_000));
      expect(res.statusCode).toBe(201);
      const created = res.json<WithdrawalBody>();
      expect(created).toMatchObject({
        status: 'REQUESTED',
        amount: { amount: 200_000, currency: 'VND' },
        bankAccountNumberMasked: '*********3456',
      });
      expect(res.body).not.toContain('0011000123456');
      expect(await walletBalance(vendor.id)).toBe(300_000n);
      const row = await t.db.vendorWithdrawal.findUniqueOrThrow({ where: { id: created.id } });
      expect(row).toMatchObject({
        bankName: 'Vietcombank',
        bankAccountNumber: '0011000123456',
        bankAccountHolder: 'NGUYEN VAN A',
        requestedById: owner.id,
      });

      const boss = await admin();
      const approved = await call(boss, 'POST', `/platform/withdrawals/${created.id}/approve`);
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toMatchObject({ status: 'APPROVED', approvedById: boss.id });
      expect(await walletBalance(vendor.id)).toBe(300_000n);

      const paid = await call(boss, 'POST', `/platform/withdrawals/${created.id}/mark-paid`, {
        transferReference: 'FT26113000123',
      });
      expect(paid.statusCode).toBe(200);
      expect(paid.json()).toMatchObject({
        status: 'PAID',
        paidById: boss.id,
        transferReference: 'FT26113000123',
        vendorName: 'Lotus Shop',
      });
      expect(await walletBalance(vendor.id)).toBe(300_000n);

      const ledger = await t.db.ledgerEntry.findMany({
        where: { withdrawalId: created.id },
        orderBy: { id: 'asc' },
      });
      // Rows of one group share a millisecond, so sort by (entry type, account).
      expect(
        ledger
          .map((e) => [e.entryType, e.account, e.amount, e.vendorId] as const)
          .sort((x, y) => (`${x[0]}/${x[1]}` < `${y[0]}/${y[1]}` ? -1 : 1)),
      ).toEqual([
        ['WITHDRAWAL', 'PAYOUT_CLEARING', 200_000n, vendor.id],
        ['WITHDRAWAL', 'VENDOR_WALLET', -200_000n, vendor.id],
        ['WITHDRAWAL_PAID', 'PAYOUT_CLEARING', -200_000n, vendor.id],
        ['WITHDRAWAL_PAID', 'VENDOR_BANK', 200_000n, vendor.id],
      ]);
      expect(new Set(ledger.map((e) => e.txnGroupId)).size).toBe(2);
      const outbox = await t.db.outboxEvent.findMany({ where: { aggregateId: created.id } });
      expect(outbox.map((e) => [e.eventType, e.aggregateType, e.payload])).toEqual([
        [
          'vendor.withdrawal.paid',
          'vendor-withdrawal',
          { withdrawalId: created.id, vendorId: vendor.id },
        ],
      ]);
      await expectBooksBalance(vendor.id);

      // The vendor sees its wallet lines (paid groups do not touch the wallet).
      const lines = await call(owner, 'GET', '/vendor/ledger');
      expect(
        lines.json<{ items: { entryType: string }[] }>().items.map((i) => i.entryType),
      ).toEqual(['WITHDRAWAL', 'ADJUSTMENT']);
    });

    it('reject (only while REQUESTED) restores the wallet and emails the reason', async () => {
      const { vendor, owner } = await shop();
      const boss = await admin();
      const first = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      const rejected = await call(boss, 'POST', `/platform/withdrawals/${first.id}/reject`, {
        reason: 'Account holder name does not match',
      });
      expect(rejected.statusCode).toBe(200);
      expect(rejected.json()).toMatchObject({
        status: 'REJECTED',
        rejectReason: 'Account holder name does not match',
        rejectedById: boss.id,
      });
      expect(await walletBalance(vendor.id)).toBe(500_000n);

      const second = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(150_000))
      ).json<WithdrawalBody>();
      await call(boss, 'POST', `/platform/withdrawals/${second.id}/approve`);
      // APPROVED may already be transferred (it is in the CSV): no reversal any more.
      const late = await call(boss, 'POST', `/platform/withdrawals/${second.id}/reject`, {
        reason: 'Bounced',
      });
      expect(late.statusCode).toBe(409);
      expect(late.json<ErrorBody>().errorCode).toBe('withdrawal.error.invalid-status');
      expect(await walletBalance(vendor.id)).toBe(350_000n);

      const reversal = await t.db.ledgerEntry.findMany({
        where: { withdrawalId: first.id, entryType: 'WITHDRAWAL_REVERSAL' },
      });
      expect(reversal.map((e) => [e.account, e.amount]).sort()).toEqual([
        ['PAYOUT_CLEARING', -100_000n],
        ['VENDOR_WALLET', 100_000n],
      ]);
      expect(
        await t.db.outboxEvent.count({ where: { eventType: 'vendor.withdrawal.rejected' } }),
      ).toBe(1);
      // A rejected withdrawal cannot be paid; a paid one cannot be rejected.
      const notApproved = await call(boss, 'POST', `/platform/withdrawals/${first.id}/mark-paid`, {
        transferReference: 'FT1',
      });
      expect(notApproved.statusCode).toBe(409);
      expect(notApproved.json<ErrorBody>().errorCode).toBe('withdrawal.error.invalid-status');
      await expectBooksBalance(vendor.id);
    });

    it('transfer-failed: APPROVED → REJECTED only with an explicit nothing-transferred, then the shop can withdraw again', async () => {
      const { vendor, owner } = await shop();
      const boss = await admin();
      const w = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(200_000))
      ).json<WithdrawalBody>();
      const url = `/platform/withdrawals/${w.id}/transfer-failed`;
      const body = { reason: 'Bank returned FT261130: account closed', nothingTransferred: true };

      // Not approved yet → the plain reject is the path.
      const early = await call(boss, 'POST', url, body);
      expect(early.statusCode).toBe(409);
      expect(early.json<ErrorBody>().errorCode).toBe('withdrawal.error.invalid-status');

      await call(boss, 'POST', `/platform/withdrawals/${w.id}/approve`);
      for (const bad of [{ reason: body.reason }, { ...body, nothingTransferred: false }]) {
        expect((await call(boss, 'POST', url, bad)).statusCode).toBe(422);
      }
      // A shop owner (no platform role) cannot do it.
      expect((await call(owner, 'POST', url, body)).statusCode).toBe(403);
      expect(await walletBalance(vendor.id)).toBe(300_000n);

      const failed = await call(boss, 'POST', url, body);
      expect(failed.statusCode).toBe(200);
      expect(failed.json()).toMatchObject({
        status: 'REJECTED',
        rejectReason: body.reason,
        rejectedById: boss.id,
        approvedById: boss.id,
      });
      expect(await walletBalance(vendor.id)).toBe(500_000n);
      const reversal = await t.db.ledgerEntry.findMany({
        where: { withdrawalId: w.id, entryType: 'WITHDRAWAL_REVERSAL' },
      });
      expect(reversal.map((e) => [e.account, e.amount]).sort()).toEqual([
        ['PAYOUT_CLEARING', -200_000n],
        ['VENDOR_WALLET', 200_000n],
      ]);
      expect(
        outboxTypes(await t.db.outboxEvent.findMany({ where: { aggregateId: w.id } })),
      ).toEqual(['vendor.withdrawal.rejected']);

      // Once reversed it can neither fail again nor be paid; the vendor is no longer blocked.
      expect((await call(boss, 'POST', url, body)).statusCode).toBe(409);
      const paid = await call(boss, 'POST', `/platform/withdrawals/${w.id}/mark-paid`, {
        transferReference: 'FT1',
      });
      expect(paid.statusCode).toBe(409);
      expect((await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))).statusCode).toBe(201);
      await expectBooksBalance(vendor.id);
    });

    it('transfer-failed on a PAID withdrawal → 409, books unchanged', async () => {
      const { vendor, owner } = await shop();
      const boss = await admin();
      const w = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      await call(boss, 'POST', `/platform/withdrawals/${w.id}/approve`);
      await call(boss, 'POST', `/platform/withdrawals/${w.id}/mark-paid`, {
        transferReference: 'FT2',
      });
      const res = await call(boss, 'POST', `/platform/withdrawals/${w.id}/transfer-failed`, {
        reason: 'Too late',
        nothingTransferred: true,
      });
      expect(res.statusCode).toBe(409);
      expect(await walletBalance(vendor.id)).toBe(400_000n);
      await expectBooksBalance(vendor.id);
    });

    it('owner cancels a REQUESTED withdrawal; not once it is approved', async () => {
      const { vendor, owner } = await shop();
      const boss = await admin();
      const a = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      const cancelled = await call(owner, 'POST', `/vendor/withdrawals/${a.id}/cancel`);
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toMatchObject({ status: 'CANCELLED' });
      expect(await walletBalance(vendor.id)).toBe(500_000n);

      const b = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      await call(boss, 'POST', `/platform/withdrawals/${b.id}/approve`);
      const late = await call(owner, 'POST', `/vendor/withdrawals/${b.id}/cancel`);
      expect(late.statusCode).toBe(409);
      expect(late.json<ErrorBody>().errorCode).toBe('withdrawal.error.invalid-status');
      expect(outboxTypes(await t.db.outboxEvent.findMany())).toEqual([]);
      await expectBooksBalance(vendor.id);

      const list = await call(owner, 'GET', '/vendor/withdrawals?status=CANCELLED');
      expect(list.json<{ items: WithdrawalBody[] }>().items.map((w) => w.id)).toEqual([a.id]);
    });
  });

  const outboxTypes = (rows: { eventType: string }[]) => rows.map((r) => r.eventType);

  describe('request rules', () => {
    it('over the balance, below the minimum, wrong currency, no / unverified bank account', async () => {
      const { owner } = await shop({ balance: 150_000 });
      const over = await call(owner, 'POST', '/vendor/withdrawals', vnd(150_001));
      expect(over.statusCode).toBe(409);
      expect(over.json<ErrorBody>().errorCode).toBe('withdrawal.error.insufficient-balance');

      const small = await call(owner, 'POST', '/vendor/withdrawals', vnd(99_999));
      expect(small.statusCode).toBe(422);
      expect(small.json<ErrorBody>()).toMatchObject({
        errorCode: 'withdrawal.error.below-minimum',
        params: { minimum: 100_000, currency: 'VND' },
      });

      const usd = await call(owner, 'POST', '/vendor/withdrawals', {
        amount: { amount: 100_000, currency: 'USD' },
      });
      expect(usd.statusCode).toBe(422);
      expect(usd.json<ErrorBody>().params).toMatchObject({ field: 'amount', expected: 'VND' });

      expect((await call(owner, 'POST', '/vendor/withdrawals', vnd(0))).statusCode).toBe(422);
      // The whole balance is allowed.
      expect((await call(owner, 'POST', '/vendor/withdrawals', vnd(150_000))).statusCode).toBe(201);

      const noBank = await shop({ bank: 'none' });
      const missing = await call(noBank.owner, 'POST', '/vendor/withdrawals', vnd(100_000));
      expect(missing.json<ErrorBody>().errorCode).toBe('withdrawal.error.bank-account-missing');
      const unverified = await shop({ bank: 'unverified' });
      const notVerified = await call(unverified.owner, 'POST', '/vendor/withdrawals', vnd(100_000));
      expect(notVerified.statusCode).toBe(409);
      expect(notVerified.json<ErrorBody>().errorCode).toBe(
        'withdrawal.error.bank-account-not-verified',
      );
      expect(await t.db.vendorWithdrawal.count()).toBe(1);
    });

    it('a zero balance cannot withdraw; the minimum only applies in its currency', async () => {
      const empty = await shop({ balance: 0 });
      const res = await call(empty.owner, 'POST', '/vendor/withdrawals', vnd(100_000));
      expect(res.json<ErrorBody>().errorCode).toBe('withdrawal.error.insufficient-balance');

      await makePlatformSettings(t.db, {
        minWithdrawalAmount: 1_000n,
        minWithdrawalCurrency: 'USD',
      });
      const { owner } = await shop({ balance: 500 });
      expect((await call(owner, 'POST', '/vendor/withdrawals', vnd(500))).statusCode).toBe(201);
    });

    it('one open request at a time; two concurrent requests → exactly one', async () => {
      const { vendor, owner } = await shop();
      const [a, b] = await Promise.all([
        call(owner, 'POST', '/vendor/withdrawals', vnd(100_000)),
        call(owner, 'POST', '/vendor/withdrawals', vnd(120_000)),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
      const loser = a.statusCode === 409 ? a : b;
      expect(loser.json<ErrorBody>().errorCode).toBe('withdrawal.error.open-request-exists');
      expect(await t.db.vendorWithdrawal.count()).toBe(1);
      const winner = a.statusCode === 201 ? a : b;
      expect(await walletBalance(vendor.id)).toBe(
        500_000n - BigInt(winner.json<WithdrawalBody>().amount.amount),
      );
      // Still open after approval.
      const boss = await admin();
      await call(boss, 'POST', `/platform/withdrawals/${winner.json<WithdrawalBody>().id}/approve`);
      expect((await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))).statusCode).toBe(409);
      await expectBooksBalance(vendor.id);
    });

    it('same Idempotency-Key replays without a second debit; a new key is a new request', async () => {
      const { vendor, owner } = await shop();
      const key = ulid();
      const first = await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000), key);
      const replay = await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000), key);
      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe('true');
      expect(replay.json<WithdrawalBody>().id).toBe(first.json<WithdrawalBody>().id);
      expect(await walletBalance(vendor.id)).toBe(400_000n);
      expect(
        (await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000), null)).statusCode,
      ).toBe(400);
    });

    it('a suspended shop cannot request, but can still cancel an open request', async () => {
      const { vendor, owner } = await shop();
      const open = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      await t.db.vendor.update({ where: { id: vendor.id }, data: { status: 'SUSPENDED' } });
      // A token minted before the suspension still carries the vendor role (≤ 15 min).
      const stale = {
        authorization: `Bearer ${await t.signAccessToken(owner, ['CUSTOMER', 'VENDOR_OWNER'], vendor.id)}`,
      };
      const cancelled = await t.app.inject({
        method: 'POST',
        url: `/v1/vendor/withdrawals/${open.id}/cancel`,
        headers: { ...stale, 'idempotency-key': ulid() },
      });
      expect(cancelled.statusCode).toBe(200);
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/vendor/withdrawals',
        headers: { ...stale, 'idempotency-key': ulid() },
        payload: vnd(100_000),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<ErrorBody>().errorCode).toBe('vendor.error.suspended');
      expect(await walletBalance(vendor.id)).toBe(500_000n);
    });
  });

  describe('access', () => {
    it('vendor staff get 403 on bank account and withdrawals', async () => {
      const { vendor } = await shop();
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
      for (const [method, url, body] of [
        ['GET', '/vendor/bank-account', undefined],
        [
          'PUT',
          '/vendor/bank-account',
          { bankName: 'X', accountNumber: '123456789', accountHolder: 'Y' },
        ],
        ['GET', '/vendor/withdrawals', undefined],
        ['POST', '/vendor/withdrawals', vnd(100_000)],
      ] as const) {
        expect((await call(staff, method, url, body)).statusCode).toBe(403);
      }
      expect(await t.db.vendorWithdrawal.count()).toBe(0);
    });

    it('IDOR: another shop’s withdrawal is 404 for cancel and absent from lists', async () => {
      const a = await shop();
      const b = await shop();
      const w = (
        await call(a.owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      const res = await call(b.owner, 'POST', `/vendor/withdrawals/${w.id}/cancel`);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().errorCode).toBe('withdrawal.error.not-found');
      expect(
        (await call(b.owner, 'GET', '/vendor/withdrawals')).json<{ items: unknown[] }>().items,
      ).toEqual([]);
      expect((await t.db.vendorWithdrawal.findUniqueOrThrow({ where: { id: w.id } })).status).toBe(
        'REQUESTED',
      );
    });

    it('platform actions: admin only, re-checked; no acting on your own shop; unknown → 404', async () => {
      const { vendor, owner } = await shop();
      const w = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(100_000))
      ).json<WithdrawalBody>();
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      expect((await call(staff, 'GET', '/platform/withdrawals')).statusCode).toBe(403);
      expect((await call(staff, 'POST', `/platform/withdrawals/${w.id}/approve`)).statusCode).toBe(
        403,
      );
      expect(
        (await call(staff, 'GET', '/platform/tax-withholdings?from=2026-11-01&to=2026-11-30'))
          .statusCode,
      ).toBe(403);

      // An admin who also owns the shop: separation of duties.
      await t.db.userRole.create({
        data: { id: ulid(), userId: owner.id, role: 'PLATFORM_ADMIN' },
      });
      const self = await call(owner, 'POST', `/platform/withdrawals/${w.id}/approve`);
      expect(self.statusCode).toBe(403);
      expect(self.json<ErrorBody>().params).toMatchObject({ reason: 'self-moderation' });
      const selfVerify = await call(
        owner,
        'POST',
        `/platform/vendors/${vendor.id}/bank-account/verify`,
        {
          updatedAt: new Date().toISOString(),
        },
      );
      expect(selfVerify.statusCode).toBe(403);

      const boss = await admin();
      expect((await call(boss, 'POST', `/platform/withdrawals/${ulid()}/approve`)).statusCode).toBe(
        404,
      );
    });
  });

  describe('bank account', () => {
    it('owner enters it (masked back), a change clears the verification, same details keep it', async () => {
      const { vendor, owner } = await shop({ bank: 'none', balance: 0 });
      expect((await call(owner, 'GET', '/vendor/bank-account')).json()).toEqual({
        bankAccount: null,
      });
      const body = { bankName: 'ACB', accountNumber: '987654321', accountHolder: 'TRAN THI B' };
      const saved = await call(owner, 'PUT', '/vendor/bank-account', body);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({
        bankAccount: { bankName: 'ACB', accountNumberMasked: '*****4321', verifiedAt: null },
      });
      expect(saved.body).not.toContain('987654321');
      // The audit log (T11.5) records the change with the account number redacted.
      const [audit] = await t.db.auditLog.findMany({ where: { vendorId: vendor.id } });
      expect(audit?.metadata).toMatchObject({
        method: 'PUT',
        body: { bankName: 'ACB', accountNumber: '[redacted]', accountHolder: 'TRAN THI B' },
      });
      expect(JSON.stringify(audit?.metadata)).not.toContain('987654321');

      const boss = await admin();
      const full = await call(boss, 'GET', `/platform/vendors/${vendor.id}/bank-account`);
      const { bankAccount } = full.json<{
        bankAccount: { accountNumber: string; updatedAt: string };
      }>();
      expect(bankAccount.accountNumber).toBe('987654321');
      const verified = await call(
        boss,
        'POST',
        `/platform/vendors/${vendor.id}/bank-account/verify`,
        {
          updatedAt: bankAccount.updatedAt,
        },
      );
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({ bankAccount: { verifiedById: boss.id } });

      // Re-saving the same details keeps the verification…
      await call(owner, 'PUT', '/vendor/bank-account', body);
      const row = await t.db.vendorBankAccount.findUniqueOrThrow({
        where: { vendorId: vendor.id },
      });
      expect(row.verifiedAt).not.toBeNull();
      // …a change clears it.
      await call(owner, 'PUT', '/vendor/bank-account', { ...body, accountNumber: '111122223333' });
      const changed = await t.db.vendorBankAccount.findUniqueOrThrow({
        where: { vendorId: vendor.id },
      });
      expect(changed).toMatchObject({
        accountNumber: '111122223333',
        verifiedAt: null,
        verifiedById: null,
      });
    });

    it('verify refuses a version the admin did not look at (409) and an absent account (404)', async () => {
      const { vendor } = await shop({ bank: 'unverified' });
      const boss = await admin();
      const stale = await call(boss, 'POST', `/platform/vendors/${vendor.id}/bank-account/verify`, {
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json<ErrorBody>().errorCode).toBe('withdrawal.error.bank-account-changed');
      expect(
        (await t.db.vendorBankAccount.findUniqueOrThrow({ where: { vendorId: vendor.id } }))
          .verifiedAt,
      ).toBeNull();

      const none = await shop({ bank: 'none' });
      const absent = await call(
        boss,
        'POST',
        `/platform/vendors/${none.vendor.id}/bank-account/verify`,
        {
          updatedAt: new Date().toISOString(),
        },
      );
      expect(absent.statusCode).toBe(404);
    });

    it('approving an application creates the shop with the application’s bank account, unverified', async () => {
      const applicant = await makeUser(t.db);
      const application = await t.db.vendorApplication.create({
        data: {
          id: ulid(),
          applicantId: applicant.id,
          businessLicenseUrl: `kyc/${applicant.id}/license.pdf`,
          taxId: '0312345678',
          nationalIdNumber: '079200000001',
          nationalIdUrl: `kyc/${applicant.id}/id.png`,
          bankName: 'Techcombank',
          bankAccountNumber: '19033333333333',
          accountHolder: 'LE VAN C',
        },
      });
      const reviewer = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const res = await call(
        reviewer,
        'POST',
        `/platform/vendor-applications/${application.id}/approve`,
        {
          slug: 'le-shop',
          displayName: 'Le Shop',
        },
      );
      expect(res.statusCode).toBe(200);
      const { vendorId } = res.json<{ vendorId: string }>();
      expect(await t.db.vendorBankAccount.findUniqueOrThrow({ where: { vendorId } })).toMatchObject(
        {
          bankName: 'Techcombank',
          accountNumber: '19033333333333',
          accountHolder: 'LE VAN C',
          verifiedAt: null,
        },
      );
      expect((await t.db.vendor.findUniqueOrThrow({ where: { id: vendorId } })).taxpayerType).toBe(
        'HOUSEHOLD',
      );
    });
  });

  describe('platform vendor + settings fields', () => {
    it('vendor list shows taxpayer type + bank status; admin sets the taxpayer type', async () => {
      const verified = await shop();
      await shop({ bank: 'unverified' });
      const legacy = await shop({ bank: 'none' });
      // A shop that predates T11.1: the migration left its type NULL (not confirmed).
      await t.db.vendor.update({ where: { id: legacy.vendor.id }, data: { taxpayerType: null } });
      const boss = await admin();
      const list = await call(boss, 'GET', '/platform/vendors');
      expect(list.statusCode).toBe(200);
      const statuses = list
        .json<{ items: { bankAccountStatus: string; taxpayerType: string | null }[] }>()
        .items.map((v) => `${v.bankAccountStatus}/${v.taxpayerType ?? 'null'}`);
      expect(statuses.sort()).toEqual(['NONE/null', 'UNVERIFIED/HOUSEHOLD', 'VERIFIED/HOUSEHOLD']);
      const confirmed = await call(
        boss,
        'PUT',
        `/platform/vendors/${legacy.vendor.id}/taxpayer-type`,
        { taxpayerType: 'INDIVIDUAL' },
      );
      expect(confirmed.json()).toMatchObject({ taxpayerType: 'INDIVIDUAL' });
      const set = await call(boss, 'PUT', `/platform/vendors/${verified.vendor.id}/taxpayer-type`, {
        taxpayerType: 'COMPANY',
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ taxpayerType: 'COMPANY', bankAccountStatus: 'VERIFIED' });
      const bad = await call(boss, 'PUT', `/platform/vendors/${verified.vendor.id}/taxpayer-type`, {
        taxpayerType: 'NGO',
      });
      expect(bad.statusCode).toBe(422);
    });

    it('settings read + patch the withholding rates and the minimum withdrawal', async () => {
      const boss = await admin();
      expect((await call(boss, 'GET', '/platform/settings')).json()).toMatchObject({
        vatWithholdBps: 100,
        pitWithholdBps: 50,
        minWithdrawal: { amount: 100_000, currency: 'VND' },
      });
      const ok = await call(boss, 'PATCH', '/platform/settings', {
        vatWithholdBps: 200,
        minWithdrawal: { amount: 2_000, currency: 'USD' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({
        vatWithholdBps: 200,
        pitWithholdBps: 50,
        minWithdrawal: { amount: 2_000, currency: 'USD' },
      });
      expect(
        (await call(boss, 'PATCH', '/platform/settings', { pitWithholdBps: 1_001 })).statusCode,
      ).toBe(422);
    });
  });

  describe('exports + tax report', () => {
    it('transfer CSV: full account numbers, quoted cells, formula characters neutralised', async () => {
      const { vendor, owner } = await shop();
      await t.db.vendor.update({
        where: { id: vendor.id },
        data: { displayName: '=HYPERLINK("x")' },
      });
      const w = (
        await call(owner, 'POST', '/vendor/withdrawals', vnd(250_000))
      ).json<WithdrawalBody>();
      const boss = await admin();
      await call(boss, 'POST', `/platform/withdrawals/${w.id}/approve`);

      const csv = await call(boss, 'GET', '/platform/withdrawals/export');
      expect(csv.statusCode).toBe(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.headers['content-disposition']).toContain('withdrawals.csv');
      expect(csv.body.charCodeAt(0)).toBe(0xfeff); // BOM for Excel
      const lines = csv.body.slice(1).trim().split('\r\n');
      expect(lines[0]).toBe(
        '"withdrawal_id","shop","shop_slug","bank_name","account_number","account_holder","amount","currency","status","requested_at","approved_at","transfer_reference"',
      );
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain(`"${w.id}","'=HYPERLINK(""x"")"`);
      // Account number as Excel text (leading zeros kept, no rounding past 15 digits).
      expect(lines[1]).toContain('"=""0011000123456""","NGUYEN VAN A","250000","VND","APPROVED"');
      // Only APPROVED by default; REQUESTED on demand.
      const requested = await call(boss, 'GET', '/platform/withdrawals/export?status=REQUESTED');
      expect(requested.body.trim().split('\r\n')).toHaveLength(1);
    });

    it('tax report: per shop + type + currency over Vietnam days, totals per currency, CSV', async () => {
      const a = await shop({ balance: 0 });
      const b = await shop({ balance: 0 });
      const boss = await admin();
      const record = async (
        vendorId: string,
        createdAt: string,
        base: bigint,
        vat: bigint,
        pit: bigint,
        currency: 'VND' | 'USD' = 'VND',
      ) => {
        const subOrder = await subOrderOf(vendorId, currency);
        await t.db.vendorTaxWithholding.create({
          data: {
            id: ulid(),
            vendorId,
            subOrderId: subOrder,
            taxpayerType: 'HOUSEHOLD',
            currency,
            baseAmount: base,
            vatBps: 100,
            pitBps: 50,
            vatAmount: vat,
            pitAmount: pit,
            createdAt: new Date(createdAt),
          },
        });
      };
      // 2026-11-01 00:00 in Vietnam = 2026-10-31T17:00Z: the first is in, the second just before.
      await record(a.vendor.id, '2026-10-31T17:00:00.000Z', 95_000n, 950n, 475n);
      await record(a.vendor.id, '2026-10-31T16:59:59.999Z', 10_000n, 100n, 50n);
      await record(a.vendor.id, '2026-11-30T16:59:59.999Z', 200_000n, 2_000n, 1_000n);
      await record(b.vendor.id, '2026-11-15T03:00:00.000Z', 1_000n, 10n, 5n, 'USD');
      // 2026-11-30T17:00Z is already 1 December in Vietnam.
      await record(b.vendor.id, '2026-11-30T17:00:00.000Z', 50_000n, 500n, 250n);

      const res = await call(
        boss,
        'GET',
        '/platform/tax-withholdings?from=2026-11-01&to=2026-11-30',
      );
      expect(res.statusCode).toBe(200);
      const report = res.json<{
        rows: { vendorId: string; payoutCount: number; base: object; total: object }[];
        totals: object[];
      }>();
      expect(report.rows.map((r) => [r.vendorId, r.payoutCount, r.base, r.total])).toEqual(
        expect.arrayContaining([
          [
            a.vendor.id,
            2,
            { amount: 295_000, currency: 'VND' },
            { amount: 4_425, currency: 'VND' },
          ],
          [b.vendor.id, 1, { amount: 1_000, currency: 'USD' }, { amount: 15, currency: 'USD' }],
        ]),
      );
      expect(report.rows).toHaveLength(2);
      expect(report.totals).toEqual([
        {
          currency: 'USD',
          payoutCount: 1,
          base: { amount: 1_000, currency: 'USD' },
          vat: { amount: 10, currency: 'USD' },
          pit: { amount: 5, currency: 'USD' },
          total: { amount: 15, currency: 'USD' },
        },
        {
          currency: 'VND',
          payoutCount: 2,
          base: { amount: 295_000, currency: 'VND' },
          vat: { amount: 2_950, currency: 'VND' },
          pit: { amount: 1_475, currency: 'VND' },
          total: { amount: 4_425, currency: 'VND' },
        },
      ]);

      const csv = await call(
        boss,
        'GET',
        '/platform/tax-withholdings/export?from=2026-11-01&to=2026-11-30',
      );
      expect(csv.statusCode).toBe(200);
      expect(csv.body).toContain('"USD","1","10.00","0.10","0.05","0.15"');
      expect(csv.body).toContain('"VND","2","295000","2950","1475","4425"');

      const backwards = await call(
        boss,
        'GET',
        '/platform/tax-withholdings?from=2026-12-01&to=2026-11-01',
      );
      expect(backwards.statusCode).toBe(422);
    });
  });

  /** A COMPLETED sub-order of `vendorId` (the FK target of a tax record). */
  async function subOrderOf(vendorId: string, currency: 'VND' | 'USD'): Promise<string> {
    const customer = await makeUser(t.db);
    const orderId = ulid();
    await t.db.order.create({
      data: {
        id: orderId,
        customerId: customer.id,
        status: 'COMPLETED',
        currency,
        itemsTotalAmount: 0n,
        shippingTotalAmount: 0n,
        grandTotalAmount: 0n,
        idempotencyKey: ulid(),
      },
    });
    const id = ulid();
    await t.db.subOrder.create({
      data: {
        id,
        orderId,
        vendorId,
        status: 'COMPLETED',
        subtotalAmount: 0n,
        shippingAmount: 0n,
        currency,
        shippingAddress: {},
      },
    });
    return id;
  }
});
