import { expect, test } from '@playwright/test';
import { subOrderNet } from '@repo/core';
import { ORIGINS } from '../support/config';
import { one, query } from '../support/db';
import { runJob } from '../support/jobs';
import { signIn } from '../support/sessions';
import { requireState } from '../support/state';

// Flow d — payouts. There is no fake clock: time is moved by back-dating timestamps and lowering
// the hold period, then the real `release-payouts` job runs once. Each vendor wallet must grow by
// exactly the net of its sub-order minus the tax withheld from household shops (G2):
// net = subtotal + shipping − vendorDiscount − commission; tax = 1.5% of (subtotal − vendorDiscount).

// Independent arithmetic from the seed prices, at the seed commission of 10 % of the subtotal.
const COMMISSION_BPS = 1_000;
const NET = {
  vendorA: 199_000 + 30_000 - (199_000 * COMMISSION_BPS) / 10_000, // 209 100
  vendorB: 89_000 + 25_000 - (89_000 * COMMISSION_BPS) / 10_000, // 105 100
} as const;
// Seeded shops are HOUSEHOLD taxpayers (T11.1, G2): 1% VAT + 0.5% PIT of the goods value
// (subtotal − vendor discount, shipping excluded) is withheld at payout.
const VAT_BPS = 100;
const PIT_BPS = 50;
const TAX = {
  vendorA: (199_000 * VAT_BPS) / 10_000 + (199_000 * PIT_BPS) / 10_000, // 1 990 + 995 = 2 985
  vendorB: (89_000 * VAT_BPS) / 10_000 + (89_000 * PIT_BPS) / 10_000, // 890 + 445 = 1 335
} as const;
/** What each wallet actually gains: net − tax withheld. */
const CREDIT = {
  vendorA: NET.vendorA - TAX.vendorA, // 206 115
  vendorB: NET.vendorB - TAX.vendorB, // 103 765
} as const;

test('released payouts credit each vendor wallet with the exact net', async ({ browser }) => {
  const { vendorA, vendorB } = requireState('subOrders');
  const orderId = requireState('orderId');

  const settings = await one<{
    commission_bps: number;
    vat_withhold_bps: number;
    pit_withhold_bps: number;
  }>('SELECT commission_bps, vat_withhold_bps, pit_withhold_bps FROM platform_settings');
  expect(settings.commission_bps, 'seed commission changed — update NET above').toBe(
    COMMISSION_BPS,
  );
  expect(
    [settings.vat_withhold_bps, settings.pit_withhold_bps],
    'withholding rates changed — update TAX above',
  ).toEqual([VAT_BPS, PIT_BPS]);

  // Drive time: the customer confirmed one sub-order (flow c); the other has been DELIVERED for
  // longer than the refund window, so auto-complete finishes it.
  await query(
    `UPDATE sub_orders SET delivered_at = (now() AT TIME ZONE 'UTC') - interval '8 days'
      WHERE order_id = $1 AND status = 'DELIVERED'`,
    [orderId],
  );
  runJob('auto-complete-sub-orders');
  const statuses = await query<{ status: string }>(
    'SELECT status FROM sub_orders WHERE order_id = $1',
    [orderId],
  );
  expect(statuses.map((s) => s.status)).toEqual(['COMPLETED', 'COMPLETED']);

  // Hold period 0 → every completed sub-order is due; back-date completion anyway for clarity.
  await query('UPDATE platform_settings SET hold_period_days = 0');
  await query(
    `UPDATE sub_orders SET completed_at = (now() AT TIME ZONE 'UTC') - interval '1 hour' WHERE order_id = $1`,
    [orderId],
  );
  runJob('release-payouts');

  // Ground truth in the database: wallets and the books.
  const wallets = await query<{ slug: string; balance: string }>(
    `SELECT v.slug, w.balance_amount::text AS balance
       FROM wallets w JOIN vendors v ON v.id = w.vendor_id ORDER BY v.slug`,
  );
  expect(wallets).toEqual([
    { slug: 'vendor-a', balance: String(CREDIT.vendorA) },
    { slug: 'vendor-b', balance: String(CREDIT.vendorB) },
  ]);
  const withheld = await query<{ slug: string; total: string }>(
    `SELECT v.slug, (t.vat_amount + t.pit_amount)::text AS total
       FROM vendor_tax_withholdings t JOIN vendors v ON v.id = t.vendor_id ORDER BY v.slug`,
  );
  expect(withheld).toEqual([
    { slug: 'vendor-a', total: String(TAX.vendorA) },
    { slug: 'vendor-b', total: String(TAX.vendorB) },
  ]);
  // The system's own commission figures agree with the pure pricing function of @repo/core.
  const rows = await query<{ id: string; subtotal: string; shipping: string; commission: string }>(
    `SELECT id, subtotal_amount::text AS subtotal, shipping_amount::text AS shipping,
            commission_amount::text AS commission
       FROM sub_orders WHERE order_id = $1 ORDER BY id`,
    [orderId],
  );
  const zero = { amount: 0, currency: 'VND' } as const;
  const money = (value: string) => ({ amount: Number(value), currency: 'VND' }) as const;
  const nets = rows.map(
    (r) =>
      subOrderNet({
        subtotal: money(r.subtotal),
        shipping: money(r.shipping),
        vendorDiscount: zero,
        platformDiscount: zero,
        commission: money(r.commission),
      }).amount,
  );
  expect(nets.sort()).toEqual([NET.vendorA, NET.vendorB].sort());
  expect(vendorA).toBeTruthy();
  expect(vendorB).toBeTruthy();
  for (const entryType of ['PAYOUT_OUT', 'TAX_WITHHOLDING']) {
    const { sum } = await one<{ sum: string }>(
      `SELECT coalesce(sum(amount), 0)::text AS sum FROM ledger_entries WHERE entry_type = $1::"LedgerEntryType"`,
      [entryType],
    );
    expect(sum, `${entryType} groups are zero-sum`).toBe('0');
  }

  // What each vendor owner sees in the portal.
  for (const [account, net] of [
    ['vendorA', CREDIT.vendorA],
    ['vendorB', CREDIT.vendorB],
  ] as const) {
    const context = await browser.newContext({ locale: 'en-US' });
    await context.addInitScript(() => localStorage.setItem('admin.locale', 'en'));
    await signIn(context, account);
    const page = await context.newPage();
    try {
      await page.goto(`${ORIGINS.admin}/vendor/wallet`);
      await expect(page.getByText(net.toLocaleString('en-US')).first()).toBeVisible();
      await expect(page.getByText('Nothing pending.')).toBeVisible();
    } finally {
      await context.close();
    }
  }
});
