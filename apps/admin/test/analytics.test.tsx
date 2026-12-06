import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { effectiveRange, isValidRange, moneyToDecimal, presetRange, toCsv } from '@/lib/analytics';
import { appRoutes } from '@/router/routes';
import { json, makeUser, VENDOR_ID } from './fixtures';
import { stubApi } from './vendor/fake-api';

const VND = (amount: number) => ({ amount, currency: 'VND' as const });
const USD = (amount: number) => ({ amount, currency: 'USD' as const });
const RANGE = { timeZone: 'Asia/Ho_Chi_Minh', currency: 'VND' };

function rangeOf(request: Request) {
  const url = new URL(request.url);
  return {
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
    currency: url.searchParams.get('currency'),
  };
}

function platformSummary(request: Request) {
  const { from, to, currency } = rangeOf(request);
  const money = currency === 'USD' ? USD : VND;
  return json({
    ...RANGE,
    from,
    to,
    currency: currency ?? 'VND',
    gmv: money(580_000),
    orders: 3,
    averageOrderValue: money(193_333),
    platformDiscount: money(5_000),
    refunds: money(280_000),
    refundedSubOrders: 2,
    netGmv: money(300_000),
    commission: money(30_000),
    platformRevenue: money(6_000),
    activeVendors: 3,
    sellingVendors: 2,
    newCustomers: 1,
  });
}

function platformSeries(request: Request) {
  const { from, to } = rangeOf(request);
  return json({
    ...RANGE,
    from,
    to,
    points: [
      {
        date: '2026-11-28',
        gmv: VND(100_000),
        orders: 1,
        refunds: VND(0),
        platformRevenue: VND(0),
      },
      { date: '2026-11-29', gmv: VND(0), orders: 0, refunds: VND(0), platformRevenue: VND(-500) },
      {
        date: '2026-11-30',
        gmv: VND(250_000),
        orders: 2,
        refunds: VND(30_000),
        platformRevenue: VND(4_000),
      },
    ],
  });
}

const PLATFORM_ROUTES = {
  'GET /v1/platform/analytics/queues': () =>
    json({ pendingApplications: 0, pendingRefunds: 0, failedRefunds: 0, openWithdrawals: 0 }),
  'GET /v1/platform/analytics/summary': platformSummary,
  'GET /v1/platform/analytics/timeseries': platformSeries,
  'GET /v1/platform/analytics/top-vendors': (r: Request) =>
    json({
      ...RANGE,
      ...rangeOf(r),
      currency: 'VND',
      items: [
        {
          vendorId: '01JC00000000000000000000V1',
          displayName: 'Shop B',
          slug: 'shop-b',
          gmv: VND(300_000),
          orders: 1,
        },
      ],
    }),
  'GET /v1/platform/analytics/top-categories': (r: Request) =>
    json({
      ...RANGE,
      ...rangeOf(r),
      currency: 'VND',
      items: [
        {
          categoryId: '01JC00000000000000000000C1',
          name: 'Shirts',
          slug: 'shirts',
          itemSales: VND(150_000),
          units: 3,
          orders: 2,
        },
      ],
    }),
  'GET /v1/platform/orders': () => json({ items: [], nextCursor: null }),
};

function vendorSummary(earnings: boolean) {
  return (request: Request) =>
    json({
      ...RANGE,
      ...rangeOf(request),
      currency: 'VND',
      sales: VND(400_000),
      orders: 3,
      averageOrderValue: VND(133_333),
      unitsSold: 4,
      customers: 2,
      refunds: VND(80_000),
      refundedOrders: 1,
      netSales: VND(320_000),
      earnings: earnings
        ? { commission: VND(30_000), net: VND(290_000), paidOut: VND(150_000) }
        : null,
    });
}

function vendorRoutes(earnings: boolean) {
  return {
    'GET /v1/vendor/sub-orders/counts': () =>
      json({ PAID: 250, PROCESSING: 7, SHIPPED: 0, DELIVERED: 0, COMPLETED: 0, REFUNDED: 1 }),
    'GET /v1/vendor/wallet': () =>
      json({ id: '01JC0000000000000000000WA1', vendorId: VENDOR_ID, balance: VND(1), pending: [] }),
    'GET /v1/vendor/analytics/summary': vendorSummary(earnings),
    'GET /v1/vendor/analytics/timeseries': (r: Request) =>
      json({
        ...RANGE,
        ...rangeOf(r),
        currency: 'VND',
        points: [{ date: '2026-11-30', sales: VND(400_000), orders: 3, refunds: VND(80_000) }],
      }),
    'GET /v1/vendor/analytics/top-products': (r: Request) =>
      json({
        ...RANGE,
        ...rangeOf(r),
        currency: 'VND',
        items: [
          {
            productId: '01JC00000000000000000000P1',
            name: 'Shirt',
            slug: 'shirt',
            units: 4,
            sales: VND(380_000),
            orders: 3,
          },
        ],
      }),
  };
}

function renderAs(roles: Role[], path: string) {
  authStore.setState({ status: 'authenticated', accessToken: 'token', user: makeUser(roles) });
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const ui = () => userEvent.setup({ pointerEventsCheck: 0 });

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => {
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('analytics helpers', () => {
  it('writes money as exact decimals for CSV', () => {
    expect(moneyToDecimal(USD(1999))).toBe('19.99');
    expect(moneyToDecimal(USD(5))).toBe('0.05');
    expect(moneyToDecimal(USD(-150))).toBe('-1.50');
    expect(moneyToDecimal(VND(150_000))).toBe('150000');
    expect(moneyToDecimal(VND(-500))).toBe('-500');
  });

  it('quotes CSV cells that need it', () => {
    expect(
      toCsv([
        ['a', 'b,c'],
        ['say "hi"', 3],
      ]),
    ).toBe('a,"b,c"\r\n"say ""hi""",3');
  });

  it('neutralises formula-like text cells but keeps numbers numeric', () => {
    expect(
      toCsv([
        ['=HYPERLINK("http://evil","x")', "=cmd|' /C calc'!A0", '+1', '@SUM(A1)', '-x', '\tA'],
        ['-1.50', '-500', -3, '2026-11-05', 'Shop A'],
      ]),
    ).toBe(
      `"'=HYPERLINK(""http://evil"",""x"")",'=cmd|' /C calc'!A0,'+1,'@SUM(A1),'-x,'\tA\r\n` +
        '-1.50,-500,-3,2026-11-05,Shop A',
    );
  });

  it('takes presets in Vietnam time and validates custom ranges', () => {
    // 17:30 UTC on Nov 29 is already Nov 30 in Vietnam.
    expect(presetRange(7, new Date('2026-11-29T17:30:00Z'))).toEqual({
      from: '2026-11-24',
      to: '2026-11-30',
    });
    expect(isValidRange('2026-11-01', '2026-11-30')).toBe(true);
    expect(isValidRange('2026-11-30', '2026-11-01')).toBe(false);
    expect(isValidRange('2025-01-01', '2026-11-30')).toBe(false);
    expect(isValidRange('', '2026-11-30')).toBe(false);
    const now = new Date('2026-11-30T05:00:00Z');
    expect(effectiveRange({ from: '2026-11-02', to: '2026-11-03' }, now)).toEqual({
      from: '2026-11-02',
      to: '2026-11-03',
    });
    expect(effectiveRange({ from: '2026-11-02' }, now)).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
  });
});

describe('platform dashboard analytics', () => {
  it('shows the KPIs, the daily chart, the rankings, and asks for the last 30 days', async () => {
    const api = stubApi(PLATFORM_ROUTES);
    renderAs(['PLATFORM_STAFF'], '/platform');

    const gmv = (await screen.findByText('GMV', { selector: 'span' })).parentElement;
    await waitFor(() => expect(gmv?.textContent).toMatch(/580,000/));
    expect(screen.getByText('Net GMV').parentElement?.textContent).toMatch(/300,000/);
    expect(screen.getByText('2 sub-order(s) refunded in the period.')).toBeTruthy();
    expect(await screen.findByText('Shop B')).toBeTruthy();
    expect(screen.getByText('Shirts')).toBeTruthy();

    const chart = await screen.findByRole('img', { name: 'GMV' });
    expect(chart.querySelectorAll('path')).toHaveLength(2);

    const summary = api.find('GET /v1/platform/analytics/summary')[0];
    if (!summary) throw new Error('summary not requested');
    const asked = rangeOf(summary);
    expect(asked.currency).toBeNull();
    expect(asked.from && asked.to && asked.to > asked.from).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Last 30 days' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('switches the chart metric, the period and the currency', async () => {
    const api = stubApi(PLATFORM_ROUTES);
    const user = ui();
    const router = renderAs(['PLATFORM_STAFF'], '/platform');

    await screen.findByRole('img', { name: 'GMV' });
    const metric = screen.getByRole('group', { name: 'Chart' });
    await user.click(within(metric).getByRole('button', { name: 'Platform revenue' }));
    const revenue = screen.getByRole('img', { name: 'Platform revenue' });
    // The negative day draws a bar below the baseline too.
    expect(revenue.querySelectorAll('path')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(router.state.location.search).toMatch(/from=/));
    const last = api.find('GET /v1/platform/analytics/summary').at(-1);
    if (!last) throw new Error('no summary request');
    const seven = presetRange(7);
    expect(rangeOf(last)).toMatchObject({ from: seven.from, to: seven.to });

    await user.selectOptions(screen.getByLabelText('Currency'), 'USD');
    await waitFor(() =>
      expect(rangeOf(api.find('GET /v1/platform/analytics/summary').at(-1) ?? last).currency).toBe(
        'USD',
      ),
    );
    await waitFor(() =>
      expect(screen.getByText('GMV', { selector: 'span' }).parentElement?.textContent).toMatch(
        /\$5,800\.00/,
      ),
    );
  });

  it('refuses an inverted custom range without a request', async () => {
    const api = stubApi(PLATFORM_ROUTES);
    const user = ui();
    renderAs(['PLATFORM_STAFF'], '/platform?from=2026-11-01&to=2026-11-10');
    await screen.findByRole('img', { name: 'GMV' });
    const before = api.find('GET /v1/platform/analytics/summary').length;

    const from = screen.getByLabelText('From');
    await user.clear(from);
    await user.type(from, '2026-11-20');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/Pick a start date on or before the end date/)).toBeTruthy();
    expect(api.find('GET /v1/platform/analytics/summary')).toHaveLength(before);
  });

  it('exports the daily series as CSV with exact decimals', async () => {
    stubApi(PLATFORM_ROUTES);
    const blobs: Blob[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn((blob: Blob) => {
          blobs.push(blob);
          return 'blob:csv';
        }),
        revokeObjectURL: vi.fn(),
      }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const user = ui();
    renderAs(['PLATFORM_STAFF'], '/platform?from=2026-11-28&to=2026-11-30');

    await screen.findByRole('img', { name: 'GMV' });
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(click).toHaveBeenCalledOnce();
    const blob = blobs[0];
    if (!blob) throw new Error('no CSV');
    const text = await blob.text();
    expect(text.replace(/^\uFEFF/, '').split('\r\n')).toEqual([
      'Date,GMV (VND),Orders,Refunds (VND),Platform revenue (VND)',
      '2026-11-28,100000,1,0,0',
      '2026-11-29,0,0,0,-500',
      '2026-11-30,250000,2,30000,4000',
    ]);
  });
});

describe('vendor dashboard analytics', () => {
  it('owner: exact queue counts, sales and the earnings panel', async () => {
    stubApi(vendorRoutes(true));
    renderAs(['VENDOR_OWNER'], '/vendor');

    const toAccept = await screen.findByRole('link', { name: /Paid orders to accept/ });
    await waitFor(() => expect(toAccept.textContent).toContain('250'));
    expect(screen.getByRole('link', { name: /Orders to ship/ }).textContent).toContain('7');
    await waitFor(() =>
      expect(screen.getByText('Sales', { selector: 'span' }).parentElement?.textContent).toMatch(
        /400,000/,
      ),
    );
    expect(await screen.findByText('Earnings (visible to the shop owner only)')).toBeTruthy();
    expect(screen.getByText('Paid out to the wallet').parentElement?.textContent).toMatch(
      /150,000/,
    );
    expect(await screen.findByText('Shirt')).toBeTruthy();
  });

  it('staff: sales without any wallet figure or wallet request', async () => {
    const api = stubApi(vendorRoutes(false));
    renderAs(['VENDOR_STAFF'], '/vendor');

    await waitFor(() =>
      expect(screen.getByText('Sales', { selector: 'span' }).parentElement?.textContent).toMatch(
        /400,000/,
      ),
    );
    expect(screen.queryByText('Earnings (visible to the shop owner only)')).toBeNull();
    expect(screen.queryByText('Paid out to the wallet')).toBeNull();
    expect(screen.queryByText('Wallet balance')).toBeNull();
    expect(api.find('GET /v1/vendor/wallet')).toHaveLength(0);
  });
});
