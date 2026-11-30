import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { defaultTaxPeriod } from '@/pages/platform/tax-page';
import { json, makeUser, VENDOR_ID } from './fixtures';

// T11.1 admin screens: vendor wallet payouts (bank account, withdraw, history), platform payouts
// queue, tax report, vendor payout settings. `fetch` is faked; requests are asserted.

type Handler = (request: Request) => Response | Promise<Response>;
const EMPTY = { items: [], nextCursor: null };
const AT = '2026-11-30T03:00:00.000Z';
const W1 = '01JC00000000000000000000W1';
const W2 = '01JC00000000000000000000W2';
const OTHER_VENDOR = '01JC00000000000000000000V9';

function fakeApi(routes: Record<string, Handler>) {
  const calls: Request[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push(request);
      const route = `${request.method} ${new URL(request.url).pathname}`;
      const handler = routes[route];
      if (handler) return Promise.resolve(handler(request));
      if (request.method === 'GET') return Promise.resolve(json(EMPTY));
      throw new Error(`unexpected ${route}`);
    }),
  );
  return (route: string) => calls.filter((r) => `${r.method} ${new URL(r.url).pathname}` === route);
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
const bodyOf = async (requests: Request[], index = 0) => {
  const request = requests[index];
  if (!request) throw new Error(`request #${index} was not sent`);
  return { body: (await request.clone().json()) as unknown, request };
};

const withdrawal = (over: Record<string, unknown> = {}) => ({
  id: W1,
  vendorId: VENDOR_ID,
  status: 'REQUESTED',
  amount: { amount: 100000, currency: 'VND' },
  bankName: 'Vietcombank',
  bankAccountNumberMasked: '*********3456',
  bankAccountHolder: 'NGUYEN VAN A',
  rejectReason: null,
  transferReference: null,
  approvedAt: null,
  rejectedAt: null,
  paidAt: null,
  cancelledAt: null,
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

const WALLET = {
  id: '01JC0000000000000000000WA1',
  vendorId: VENDOR_ID,
  balance: { amount: 250000, currency: 'VND' },
  pending: [],
};
const BANK = (verifiedAt: string | null) => ({
  bankAccount: {
    bankName: 'Vietcombank',
    accountNumberMasked: '*********3456',
    accountHolder: 'NGUYEN VAN A',
    verifiedAt,
    updatedAt: AT,
  },
});

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => {
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
  vi.unstubAllGlobals();
});

describe('vendor wallet: payouts', () => {
  it('withdraws to the verified account with an Idempotency-Key, then cancels from the history', async () => {
    let history: object[] = [];
    const sent = fakeApi({
      'GET /v1/vendor/wallet': () => json(WALLET),
      'GET /v1/vendor/bank-account': () => json(BANK(AT)),
      'GET /v1/vendor/withdrawals': () => json({ items: history, nextCursor: null }),
      'POST /v1/vendor/withdrawals': () => {
        history = [withdrawal()];
        return json(withdrawal(), 201);
      },
      'POST /v1/vendor/withdrawals/01JC00000000000000000000W1/cancel': () => {
        history = [withdrawal({ status: 'CANCELLED' })];
        return json(withdrawal({ status: 'CANCELLED' }));
      },
    });
    renderAs(['VENDOR_OWNER'], '/vendor/wallet');
    const user = ui();

    expect(await screen.findByText(/Vietcombank · \*{9}3456 · NGUYEN VAN A/)).toBeTruthy();
    expect(screen.getByText('Verified')).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Amount'), '300000');
    await user.click(within(dialog).getByRole('button', { name: 'Request withdrawal' }));
    expect(await within(dialog).findByText(/not more than your balance/)).toBeTruthy();
    expect(sent('POST /v1/vendor/withdrawals')).toHaveLength(0);

    await user.clear(within(dialog).getByLabelText('Amount'));
    await user.type(within(dialog).getByLabelText('Amount'), '100000');
    await user.click(within(dialog).getByRole('button', { name: 'Request withdrawal' }));
    await waitFor(() => expect(sent('POST /v1/vendor/withdrawals')).toHaveLength(1));
    const { body, request } = await bodyOf(sent('POST /v1/vendor/withdrawals'));
    expect(body).toEqual({ amount: { amount: 100000, currency: 'VND' } });
    expect(request.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);

    // An open request disables "Withdraw" and can be cancelled.
    expect(await screen.findByText('A withdrawal is already in progress.')).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Cancel withdrawal' }));
    const confirm = await screen.findByRole('dialog');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel withdrawal' }));
    await waitFor(() =>
      expect(sent('POST /v1/vendor/withdrawals/01JC00000000000000000000W1/cancel')).toHaveLength(1),
    );
  });

  it('an unverified account disables Withdraw with the reason', async () => {
    fakeApi({
      'GET /v1/vendor/wallet': () => json(WALLET),
      'GET /v1/vendor/bank-account': () => json(BANK(null)),
    });
    renderAs(['VENDOR_OWNER'], '/vendor/wallet');
    expect(await screen.findByText('Not verified')).toBeTruthy();
    expect(screen.getByText('A verified bank account is needed.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Withdraw' }).hasAttribute('disabled')).toBe(true);
  });

  it('bank account form validates digits before PUT', async () => {
    const sent = fakeApi({
      'GET /v1/vendor/wallet': () => json(WALLET),
      'GET /v1/vendor/bank-account': () => json({ bankAccount: null }),
      'PUT /v1/vendor/bank-account': () => json(BANK(null)),
    });
    renderAs(['VENDOR_OWNER'], '/vendor/wallet');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Add bank account' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Bank'), 'ACB');
    await user.type(within(dialog).getByLabelText('Account number'), '12-34');
    await user.type(within(dialog).getByLabelText('Account holder'), 'TRAN THI B');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Please check this field.')).toBeTruthy();
    expect(sent('PUT /v1/vendor/bank-account')).toHaveLength(0);

    await user.clear(within(dialog).getByLabelText('Account number'));
    await user.type(within(dialog).getByLabelText('Account number'), '987654321');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('PUT /v1/vendor/bank-account')).toHaveLength(1));
    expect((await bodyOf(sent('PUT /v1/vendor/bank-account'))).body).toEqual({
      bankName: 'ACB',
      accountNumber: '987654321',
      accountHolder: 'TRAN THI B',
    });
  });
});

const PLATFORM_ROW = (over: Record<string, unknown> = {}) => ({
  ...withdrawal(over),
  vendorName: 'Lotus Shop',
  vendorSlug: 'lotus-shop',
  requestedById: '01JC00000000000000000000A1',
  approvedById: null,
  rejectedById: null,
  paidById: null,
});

describe('platform payouts', () => {
  it('approve, reject with a reason and mark paid with a transfer reference', async () => {
    const sent = fakeApi({
      'GET /v1/platform/withdrawals': () =>
        json({
          items: [PLATFORM_ROW(), PLATFORM_ROW({ id: W2, status: 'APPROVED' })],
          nextCursor: null,
        }),
      [`POST /v1/platform/withdrawals/${W1}/approve`]: () =>
        json(PLATFORM_ROW({ status: 'APPROVED' })),
      [`POST /v1/platform/withdrawals/${W1}/reject`]: () =>
        json(PLATFORM_ROW({ status: 'REJECTED' })),
      [`POST /v1/platform/withdrawals/${W2}/mark-paid`]: () =>
        json(PLATFORM_ROW({ id: W2, status: 'PAID' })),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/payouts');
    const user = ui();

    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(sent(`POST /v1/platform/withdrawals/${W1}/approve`)).toHaveLength(1),
    );
    expect(
      sent(`POST /v1/platform/withdrawals/${W1}/approve`)[0]?.headers.get('Idempotency-Key'),
    ).toMatch(/^[0-9A-Z]{26}$/);

    const [rejectFirst] = screen.getAllByRole('button', { name: 'Reject' });
    if (!rejectFirst) throw new Error('no reject button');
    await user.click(rejectFirst);
    const rejectDialog = await screen.findByRole('dialog');
    await user.type(within(rejectDialog).getByLabelText('Reason'), 'Holder name mismatch');
    await user.click(within(rejectDialog).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(sent(`POST /v1/platform/withdrawals/${W1}/reject`)).toHaveLength(1));
    expect((await bodyOf(sent(`POST /v1/platform/withdrawals/${W1}/reject`))).body).toEqual({
      reason: 'Holder name mismatch',
    });

    await user.click(await screen.findByRole('button', { name: 'Mark paid' }));
    const paidDialog = await screen.findByRole('dialog');
    await user.click(within(paidDialog).getByRole('button', { name: 'Mark paid' }));
    expect(await within(paidDialog).findByText(/Enter the transfer reference/)).toBeTruthy();
    await user.type(within(paidDialog).getByLabelText('Transfer reference'), 'FT26113000123');
    await user.click(within(paidDialog).getByRole('button', { name: 'Mark paid' }));
    await waitFor(() =>
      expect(sent(`POST /v1/platform/withdrawals/${W2}/mark-paid`)).toHaveLength(1),
    );
    expect((await bodyOf(sent(`POST /v1/platform/withdrawals/${W2}/mark-paid`))).body).toEqual({
      transferReference: 'FT26113000123',
    });
  });

  it('transfer failed: needs the reason and the nothing-transferred tick before it is sent', async () => {
    const sent = fakeApi({
      'GET /v1/platform/withdrawals': () =>
        json({ items: [PLATFORM_ROW({ status: 'APPROVED' })], nextCursor: null }),
      [`POST /v1/platform/withdrawals/${W1}/transfer-failed`]: () =>
        json(PLATFORM_ROW({ status: 'REJECTED' })),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/payouts');
    const user = ui();
    // An APPROVED row has no plain Reject.
    await user.click(await screen.findByRole('button', { name: 'Transfer failed' }));
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    const dialog = await screen.findByRole('dialog');
    await user.type(
      within(dialog).getByLabelText('What happened (bank reference, reason)'),
      'Returned: account closed',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Transfer failed' }));
    expect(await within(dialog).findByText('Confirm that nothing was transferred.')).toBeTruthy();
    expect(sent(`POST /v1/platform/withdrawals/${W1}/transfer-failed`)).toHaveLength(0);

    await user.click(
      within(dialog).getByLabelText('I confirm no money reached the shop for this withdrawal.'),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Transfer failed' }));
    await waitFor(() =>
      expect(sent(`POST /v1/platform/withdrawals/${W1}/transfer-failed`)).toHaveLength(1),
    );
    const { body, request } = await bodyOf(
      sent(`POST /v1/platform/withdrawals/${W1}/transfer-failed`),
    );
    expect(body).toEqual({ reason: 'Returned: account closed', nothingTransferred: true });
    expect(request.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
  });

  it('exports the filtered status as CSV', async () => {
    const createObjectURL = vi.fn(() => 'blob:csv');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const sent = fakeApi({
      'GET /v1/platform/withdrawals/export': () =>
        new Response('"withdrawal_id"\r\n', { headers: { 'Content-Type': 'text/csv' } }),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/payouts');
    const user = ui();
    await user.selectOptions(await screen.findByLabelText('Status'), 'APPROVED');
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(sent('GET /v1/platform/withdrawals/export')).toHaveLength(1));
    expect(
      new URL(sent('GET /v1/platform/withdrawals/export')[0]?.url ?? '').searchParams.get('status'),
    ).toBe('APPROVED');
    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
  });

  it.each(['/platform/payouts', '/platform/tax'])('%s is admin only', async (path) => {
    fakeApi({});
    const router = renderAs(['PLATFORM_STAFF'], path);
    await waitFor(() => expect(router.state.location.pathname).toBe('/platform'));
  });
});

describe('tax report', () => {
  it('defaults to this month in Vietnam time', () => {
    expect(defaultTaxPeriod(new Date('2026-11-30T18:00:00Z'))).toEqual({
      from: '2026-12-01',
      to: '2026-12-01',
    });
    expect(defaultTaxPeriod(new Date('2026-11-15T03:00:00Z'))).toEqual({
      from: '2026-11-01',
      to: '2026-11-15',
    });
  });

  it('shows rows and per-currency totals and reloads for a new period', async () => {
    const sent = fakeApi({
      'GET /v1/platform/tax-withholdings': (request) => {
        const url = new URL(request.url);
        return json({
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          rows: [
            {
              vendorId: VENDOR_ID,
              vendorName: 'Lotus Shop',
              vendorSlug: 'lotus-shop',
              taxpayerType: 'HOUSEHOLD',
              payoutCount: 2,
              base: { amount: 295000, currency: 'VND' },
              vat: { amount: 2950, currency: 'VND' },
              pit: { amount: 1475, currency: 'VND' },
              total: { amount: 4425, currency: 'VND' },
            },
          ],
          totals: [
            {
              currency: 'VND',
              payoutCount: 2,
              base: { amount: 295000, currency: 'VND' },
              vat: { amount: 2950, currency: 'VND' },
              pit: { amount: 1475, currency: 'VND' },
              total: { amount: 4425, currency: 'VND' },
            },
          ],
        });
      },
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/tax');
    const user = ui();
    expect(await screen.findByText('Lotus Shop')).toBeTruthy();
    expect(screen.getByText('Household business')).toBeTruthy();
    expect(screen.getByText(/VND: 2 payouts/)).toBeTruthy();

    const from = screen.getByLabelText('From');
    const to = screen.getByLabelText('To');
    await user.clear(from);
    await user.type(from, '2026-10-01');
    await user.clear(to);
    await user.type(to, '2026-10-31');
    await user.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() =>
      expect(
        sent('GET /v1/platform/tax-withholdings').some(
          (r) => new URL(r.url).searchParams.get('from') === '2026-10-01',
        ),
      ).toBe(true),
    );
  });
});

describe('platform vendors: payout settings', () => {
  const VENDOR = {
    id: OTHER_VENDOR,
    slug: 'lotus-shop',
    displayName: 'Lotus Shop',
    status: 'ACTIVE',
    suspendedReason: null,
    commissionBpsOverride: null,
    ownerId: '01JC00000000000000000000A2',
    ownerName: 'Lan',
    ownerEmail: null,
    createdAt: AT,
    updatedAt: AT,
    taxpayerType: 'HOUSEHOLD',
    bankAccountStatus: 'UNVERIFIED',
  };
  const FULL = (verifiedAt: string | null) => ({
    bankAccount: {
      vendorId: OTHER_VENDOR,
      bankName: 'Vietcombank',
      accountNumber: '0011000123456',
      accountHolder: 'NGUYEN VAN A',
      verifiedAt,
      verifiedById: verifiedAt ? '01JC00000000000000000000A3' : null,
      updatedAt: AT,
    },
  });

  it('admin verifies the version shown and changes the taxpayer type; staff see no button', async () => {
    const sent = fakeApi({
      'GET /v1/platform/vendors': () => json({ items: [VENDOR], nextCursor: null }),
      [`GET /v1/platform/vendors/${OTHER_VENDOR}/bank-account`]: () => json(FULL(null)),
      [`POST /v1/platform/vendors/${OTHER_VENDOR}/bank-account/verify`]: () => json(FULL(AT)),
      [`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`]: () =>
        json({ ...VENDOR, taxpayerType: 'COMPANY' }),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/vendors');
    const user = ui();
    expect(await screen.findByText('Not verified')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Payout settings' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('0011000123456')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Verify bank account' }));
    await waitFor(() =>
      expect(sent(`POST /v1/platform/vendors/${OTHER_VENDOR}/bank-account/verify`)).toHaveLength(1),
    );
    expect(
      (await bodyOf(sent(`POST /v1/platform/vendors/${OTHER_VENDOR}/bank-account/verify`))).body,
    ).toEqual({ updatedAt: AT });

    await user.selectOptions(within(dialog).getByLabelText('Taxpayer type'), 'COMPANY');
    await user.click(within(dialog).getByRole('button', { name: 'Save taxpayer type' }));
    await waitFor(() =>
      expect(sent(`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`)).toHaveLength(1),
    );
    expect(
      (await bodyOf(sent(`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`))).body,
    ).toEqual({ taxpayerType: 'COMPANY' });
  });

  it('a shop without a confirmed taxpayer type shows "on hold" and must pick one to save', async () => {
    const sent = fakeApi({
      'GET /v1/platform/vendors': () =>
        json({ items: [{ ...VENDOR, taxpayerType: null }], nextCursor: null }),
      [`GET /v1/platform/vendors/${OTHER_VENDOR}/bank-account`]: () => json(FULL(AT)),
      [`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`]: () =>
        json({ ...VENDOR, taxpayerType: 'INDIVIDUAL' }),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/vendors');
    const user = ui();
    expect(await screen.findByText('Taxpayer type not set — payouts on hold')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Payout settings' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/its payouts are on hold until you choose/)).toBeTruthy();
    const save = within(dialog).getByRole('button', { name: 'Save taxpayer type' });
    expect(save.hasAttribute('disabled')).toBe(true);
    await user.selectOptions(within(dialog).getByLabelText('Taxpayer type'), 'INDIVIDUAL');
    await user.click(save);
    await waitFor(() =>
      expect(sent(`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`)).toHaveLength(1),
    );
    expect(
      (await bodyOf(sent(`PUT /v1/platform/vendors/${OTHER_VENDOR}/taxpayer-type`))).body,
    ).toEqual({ taxpayerType: 'INDIVIDUAL' });
  });

  it('platform staff see the payout status without the settings button', async () => {
    fakeApi({ 'GET /v1/platform/vendors': () => json({ items: [VENDOR], nextCursor: null }) });
    renderAs(['PLATFORM_STAFF'], '/platform/vendors');
    expect(await screen.findByText('Not verified')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Payout settings' })).toBeNull();
  });
});
