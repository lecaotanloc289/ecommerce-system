import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CouponAdminSchema, PlatformCategoryListSchema, type Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { couponFormToInput, couponToForm, emptyCouponForm } from '@/lib/coupon-form';
import { toCategoryRows, subtreeIds } from '@/pages/platform/categories-page';
import { appRoutes } from '@/router/routes';
import { json, makeUser, VENDOR_ID } from './fixtures';
import { EMPTY_PAGE, stubApi, type Handler } from './vendor/fake-api';

const id = (n: number): string => `01JC${String(n).padStart(22, '0')}`;
const FASHION = id(21);
const SHIRTS = id(22);
const HOME = id(23);
const COUPON = id(31);
const VENDOR = id(41);
const STAMP = '2026-11-20T03:00:00.000Z';

const category = (
  categoryId: string,
  name: string,
  parentId: string | null,
  sortOrder: number,
  extra: object = {},
) => ({
  id: categoryId,
  parentId,
  sortOrder,
  commissionBpsOverride: null,
  translations: {
    vi: { name: `${name} vi`, slug: `${name.toLowerCase()}-vi` },
    en: { name, slug: name.toLowerCase() },
  },
  productCount: 0,
  archivedAt: null,
  createdAt: STAMP,
  updatedAt: STAMP,
  ...extra,
});
const CATEGORIES = {
  items: [
    category(FASHION, 'Fashion', null, 0, { commissionBpsOverride: 1250, productCount: 3 }),
    category(SHIRTS, 'Shirts', FASHION, 0),
    category(HOME, 'Home', null, 1, { archivedAt: STAMP }),
  ],
};

const coupon = (extra: object = {}) => ({
  id: COUPON,
  scope: 'PLATFORM',
  vendorId: null,
  code: 'SUMMER10',
  discountType: 'PERCENT',
  discountBps: 1000,
  minSpend: { amount: 100_000, currency: 'VND' },
  maxRedemptions: null,
  perUserLimit: 1,
  isActive: true,
  redemptionCount: 0,
  status: 'ACTIVE',
  startsAt: '2026-11-01T00:00:00.000Z',
  endsAt: '2026-12-31T00:00:00.000Z',
  createdAt: STAMP,
  updatedAt: STAMP,
  ...extra,
});

const SETTINGS = { defaultCurrency: 'VND', supportedCurrencies: ['VND', 'USD'], maxCouponStack: 2 };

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

function only(list: Request[]): Request {
  expect(list).toHaveLength(1);
  const request = list[0];
  if (!request) throw new Error('no request');
  return request;
}

const ui = () => userEvent.setup({ pointerEventsCheck: 0 });
const rowOf = (name: string) => {
  const found = screen.getByText(name).closest('tr');
  if (!found) throw new Error(`no row for ${name}`);
  return within(found);
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useLocaleStore.setState({ locale: 'en' });
});
afterEach(() => {
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
  vi.unstubAllGlobals();
});

describe('category tree helpers', () => {
  it('computes depth, siblings and the subtree a category cannot move into', () => {
    const items = PlatformCategoryListSchema.parse(CATEGORIES).items;
    const rows = toCategoryRows(items);
    expect(rows.map((r) => [r.category.id, r.depth, r.siblings.length])).toEqual([
      [FASHION, 0, 2],
      [SHIRTS, 1, 1],
      [HOME, 0, 2],
    ]);
    expect([...subtreeIds(items, FASHION)].sort()).toEqual([FASHION, SHIRTS].sort());
  });
});

describe('platform categories page', () => {
  it('shows the tree; an admin adds a subcategory and moves a category down', async () => {
    const fake = stubApi({
      'GET /v1/platform/categories': () => json(CATEGORIES),
      'POST /v1/platform/categories': async (request) =>
        json(category(id(24), 'Pants', FASHION, 1, (await request.clone().json()) as object), 201),
      [`POST /v1/platform/categories/${FASHION}/move`]: () =>
        json(category(FASHION, 'Fashion', null, 1)),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/categories');
    const user = ui();

    expect(await screen.findByRole('table', { name: 'Categories' })).toBeTruthy();
    expect(rowOf('Fashion').getByText('12.5%')).toBeTruthy();
    expect(rowOf('Home').getByText('Archived')).toBeTruthy();
    // An archived category gets Restore instead of Archive and no "add subcategory".
    expect(rowOf('Home').getByRole('button', { name: 'Restore Home' })).toBeTruthy();
    expect(
      rowOf('Home').queryByRole('button', { name: 'Add a subcategory under Home' }),
    ).toBeNull();

    await user.click(
      rowOf('Fashion').getByRole('button', { name: 'Add a subcategory under Fashion' }),
    );
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Name (Vietnamese)'), 'Quần');
    await user.type(dialog.getByLabelText('Name (English)'), 'Pants');
    // The slugs follow the names.
    expect(dialog.getByLabelText<HTMLInputElement>('Slug (Vietnamese)').value).toBe('quan');
    await user.type(dialog.getByLabelText('Commission override (%)'), '7.5');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    const create = only(fake.find('POST /v1/platform/categories'));
    expect(await create.clone().json()).toEqual({
      translations: { vi: { name: 'Quần', slug: 'quan' }, en: { name: 'Pants', slug: 'pants' } },
      commissionBpsOverride: 750,
      parentId: FASHION,
    });
    expect(create.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(rowOf('Fashion').getByRole('button', { name: 'Move Fashion down' }));
    const move = only(fake.find(`POST /v1/platform/categories/${FASHION}/move`));
    expect(await move.clone().json()).toEqual({ parentId: null, position: 1 });
    expect(
      rowOf('Fashion').getByRole('button', { name: 'Move Fashion up' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('shows the slug clash next to the form and keeps the dialog open', async () => {
    stubApi({
      'GET /v1/platform/categories': () => json(CATEGORIES),
      [`PUT /v1/platform/categories/${SHIRTS}`]: () =>
        json({ errorCode: 'common.error.conflict', params: { field: 'slug', locale: 'EN' } }, 409),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/categories');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Edit Shirts' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByLabelText<HTMLInputElement>('Slug (English)').value).toBe('shirts');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(
      await dialog.findByText('This slug is already used by another category in that language.'),
    ).toBeTruthy();
  });

  it('moving offers only parents outside its own subtree; the cycle error is shown', async () => {
    const fake = stubApi({
      'GET /v1/platform/categories': () => json(CATEGORIES),
      [`POST /v1/platform/categories/${FASHION}/move`]: () =>
        json({ errorCode: 'category.error.cycle', params: {} }, 422),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/categories');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Move Fashion' }));
    const dialog = within(await screen.findByRole('dialog'));
    const parent = dialog.getByLabelText('Parent category');
    const options = within(parent)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['(top level)', 'Home']);
    await user.selectOptions(parent, HOME);
    await user.click(dialog.getByRole('button', { name: 'Move' }));
    expect(await dialog.findByRole('alert')).toBeTruthy();
    expect(
      await only(fake.find(`POST /v1/platform/categories/${FASHION}/move`))
        .clone()
        .json(),
    ).toEqual({
      parentId: HOME,
      position: 0,
    });
  });

  it('is read-only for platform staff', async () => {
    stubApi({ 'GET /v1/platform/categories': () => json(CATEGORIES) });
    renderAs(['PLATFORM_STAFF'], '/platform/categories');
    expect(await screen.findByText('Only platform admins can change categories.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add category' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit / })).toBeNull();
  });
});

describe('vendor commission (platform vendors page)', () => {
  const vendor = (extra: object = {}) => ({
    id: VENDOR,
    slug: 'tiem-gom',
    displayName: 'Tiệm Gốm',
    status: 'ACTIVE',
    suspendedReason: null,
    commissionBpsOverride: null,
    ownerId: id(42),
    ownerName: 'Lan',
    ownerEmail: 'lan@example.com',
    createdAt: STAMP,
    updatedAt: STAMP,
    ...extra,
  });

  it('an admin sets the override in percent; staff see it without the action', async () => {
    let current = vendor();
    const fake = stubApi({
      'GET /v1/platform/vendors': () => json({ items: [current], nextCursor: null }),
      [`PUT /v1/platform/vendors/${VENDOR}/commission`]: async (request) => {
        current = vendor((await request.clone().json()) as object);
        return json(current);
      },
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/vendors');
    const user = ui();
    expect(await rowOfAsync('Tiệm Gốm')).toBeTruthy();
    expect(rowOf('Tiệm Gốm').getByText('Default')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Change the commission of Tiệm Gốm' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Commission (%)'), '101');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(
      await dialog.findByText('Enter a percentage from 0 to 100 with at most 2 decimals.'),
    ).toBeTruthy();
    expect(fake.find(`PUT /v1/platform/vendors/${VENDOR}/commission`)).toHaveLength(0);

    await user.clear(dialog.getByLabelText('Commission (%)'));
    await user.type(dialog.getByLabelText('Commission (%)'), '2.5');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    const put = only(fake.find(`PUT /v1/platform/vendors/${VENDOR}/commission`));
    expect(await put.clone().json()).toEqual({ commissionBpsOverride: 250 });
    expect(put.headers.get('Idempotency-Key')).toBeTruthy();
    await waitFor(() => expect(rowOf('Tiệm Gốm').getByText('2.5%')).toBeTruthy());
  });

  it('platform staff get no commission action', async () => {
    stubApi({
      'GET /v1/platform/vendors': () =>
        json({ items: [vendor({ commissionBpsOverride: 800 })], nextCursor: null }),
    });
    renderAs(['PLATFORM_STAFF'], '/platform/vendors');
    expect(await screen.findByText('8%')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Change the commission/ })).toBeNull();
  });

  async function rowOfAsync(name: string) {
    return screen.findByText(name);
  }
});

describe('coupons', () => {
  it('coupon form model: percent body, untouched start sent back exactly, errors per field', () => {
    const form = couponToForm(
      CouponAdminSchema.parse({ ...coupon(), startsAt: '2026-11-01T00:00:30.123Z' }),
      'VND',
    );
    const result = couponFormToInput({ ...form, maxRedemptions: '50' });
    expect(result).toEqual({
      ok: true,
      body: {
        code: 'SUMMER10',
        discountType: 'PERCENT',
        discountBps: 1000,
        minSpend: { amount: 100_000, currency: 'VND' },
        maxRedemptions: 50,
        perUserLimit: 1,
        startsAt: '2026-11-01T00:00:30.123Z',
        endsAt: '2026-12-31T00:00:00.000Z',
        isActive: true,
      },
    });
    const bad = couponFormToInput({
      ...emptyCouponForm('VND', new Date('2026-11-30T00:00:00Z')),
      code: 'has space',
      discountType: 'FIXED',
      value: '0',
      minSpend: '1.5',
      perUserLimit: '0',
    });
    expect(bad).toEqual({
      ok: false,
      errors: { code: 'code', value: 'amount', minSpend: 'minSpend', perUserLimit: 'limit' },
    });
  });

  it('coupon form model: a cap below the uses already counted is refused before sending', () => {
    const used = couponToForm(CouponAdminSchema.parse({ ...coupon(), redemptionCount: 5 }), 'VND');
    expect(couponFormToInput({ ...used, maxRedemptions: '4' })).toEqual({
      ok: false,
      errors: { maxRedemptions: 'belowUsed' },
    });
    expect(couponFormToInput({ ...used, maxRedemptions: '5' }).ok).toBe(true);
    expect(couponFormToInput({ ...used, maxRedemptions: '' }).ok).toBe(true);
  });

  it('a platform admin creates a voucher with an Idempotency-Key', async () => {
    const fake = stubApi({
      'GET /v1/platform-settings/public': () => json(SETTINGS),
      'GET /v1/platform/coupons': () => json(EMPTY_PAGE),
      'POST /v1/platform/coupons': async (request) =>
        json(coupon((await request.clone().json()) as object), 201),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/coupons');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'New voucher' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Code'), 'tet2027');
    await user.selectOptions(dialog.getByLabelText('Type'), 'FIXED');
    await user.type(dialog.getByLabelText('Discount amount'), '50.000');
    await user.type(dialog.getByLabelText('Total uses (optional)'), '200');
    await user.click(dialog.getByRole('button', { name: 'Save voucher' }));

    const create = only(fake.find('POST /v1/platform/coupons'));
    const body = (await create.clone().json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      code: 'TET2027',
      discountType: 'FIXED',
      discount: { amount: 50_000, currency: 'VND' },
      minSpend: null,
      maxRedemptions: 200,
      perUserLimit: null,
      isActive: true,
    });
    expect(create.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
  });

  it('a used voucher keeps its value fields locked; only safe fields are edited', async () => {
    const used = coupon({ redemptionCount: 4 });
    const fake = stubApi({
      'GET /v1/platform-settings/public': () => json(SETTINGS),
      'GET /v1/platform/coupons': () => json({ items: [used], nextCursor: null }),
      [`PUT /v1/platform/coupons/${COUPON}`]: async (request) =>
        json(coupon({ ...((await request.clone().json()) as object), redemptionCount: 4 })),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/coupons');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Edit voucher SUMMER10' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(
      dialog.getByText(
        'Already used 4 times: only the end date, the limits and the switch can change.',
      ),
    ).toBeTruthy();
    for (const label of ['Code', 'Type', 'Discount (%)', 'Starts']) {
      expect(dialog.getByLabelText(label).matches(':disabled')).toBe(true);
    }
    await user.type(dialog.getByLabelText('Total uses (optional)'), '100');
    await user.click(dialog.getByRole('button', { name: 'Save voucher' }));
    const put = only(fake.find(`PUT /v1/platform/coupons/${COUPON}`));
    expect(await put.clone().json()).toMatchObject({
      code: 'SUMMER10',
      discountBps: 1000,
      startsAt: used.startsAt,
      maxRedemptions: 100,
    });
  });

  it('vendor staff read the shop vouchers but cannot change them', async () => {
    stubApi({
      'GET /v1/vendor/coupons': () =>
        json({
          items: [coupon({ scope: 'VENDOR', vendorId: VENDOR_ID, code: 'SHOP5' })],
          nextCursor: null,
        }),
    });
    renderAs(['VENDOR_STAFF'], '/vendor/coupons');
    expect(await screen.findByText('SHOP5')).toBeTruthy();
    expect(screen.getByText('Only the shop owner can change vouchers.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New voucher' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit voucher SHOP5' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Usage of SHOP5' })).toBeTruthy();
  });
});

describe('vendor shop profile', () => {
  const profile = {
    id: VENDOR_ID,
    slug: 'tiem-gom',
    displayName: 'Tiệm Gốm',
    logoUrl: 'https://cdn.example.com/logo.webp',
    bannerUrl: 'https://cdn.example.com/banner.webp',
    description: null,
    returnPolicy: { vi: 'Đổi trả 7 ngày', en: null },
    shippingPolicy: { vi: null, en: null },
    supportHours: null,
    updatedAt: STAMP,
  };

  it('the owner saves texts; untouched logo is kept, a removed banner is sent as null', async () => {
    const fake = stubApi({
      'GET /v1/vendor/profile': () => json(profile),
      'PUT /v1/vendor/profile': () =>
        json({ ...profile, bannerUrl: null, updatedAt: '2026-11-30T00:00:00.000Z' }),
    });
    renderAs(['VENDOR_OWNER'], '/vendor/settings');
    const user = ui();
    expect(await screen.findByDisplayValue('Tiệm Gốm')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Shop URL').disabled).toBe(true);
    await user.type(screen.getByLabelText('Shipping policy (English)'), 'Ships in 2 days');
    await user.type(screen.getByLabelText('Support hours'), '8:00–17:00');
    await user.click(screen.getByRole('button', { name: 'Remove Banner' }));
    await user.click(screen.getByRole('button', { name: 'Save profile' }));

    const put = only(fake.find('PUT /v1/vendor/profile'));
    expect(await put.clone().json()).toEqual({
      displayName: 'Tiệm Gốm',
      description: null,
      bannerKey: null,
      returnPolicy: { vi: 'Đổi trả 7 ngày', en: null },
      shippingPolicy: { vi: null, en: 'Ships in 2 days' },
      supportHours: '8:00–17:00',
    });
    expect(put.headers.get('Idempotency-Key')).toBeTruthy();
  });

  it('is hidden from staff', async () => {
    stubApi({ 'GET /v1/vendor/sub-orders': () => json(EMPTY_PAGE) });
    const router = renderAs(['VENDOR_STAFF'], '/vendor/settings');
    await waitFor(() => expect(router.state.location.pathname).toBe('/vendor'));
  });
});

describe('CRM voucher picker', () => {
  it('offers only the shop’s running vouchers and sends the picked id', async () => {
    const routes: Record<string, Handler> = {
      'GET /v1/vendor/products': () => json(EMPTY_PAGE),
      'GET /v1/vendor/crm/campaigns': () => json(EMPTY_PAGE),
      'GET /v1/vendor/coupons': () =>
        json({
          items: [
            coupon({ id: id(51), scope: 'VENDOR', vendorId: VENDOR_ID, code: 'BACK10' }),
            coupon({
              id: id(52),
              scope: 'VENDOR',
              vendorId: VENDOR_ID,
              code: 'OLD',
              status: 'EXPIRED',
            }),
            coupon({
              id: id(53),
              scope: 'VENDOR',
              vendorId: VENDOR_ID,
              code: 'SOON',
              status: 'SCHEDULED',
            }),
          ],
          nextCursor: null,
        }),
      'POST /v1/vendor/crm/campaigns': async (request) =>
        json({ id: id(60), ...((await request.clone().json()) as object) }, 201),
    };
    const fake = stubApi(routes);
    renderAs(['VENDOR_OWNER'], '/vendor/crm/campaigns/new');
    const user = ui();
    await user.type(await screen.findByLabelText('Name'), 'Comeback');
    await user.type(
      screen.getByLabelText('Message (Vietnamese)'),
      'Chào {{customerName}, dùng {{couponCode}',
    );
    const picker = screen.getByLabelText('Voucher (optional)');
    await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(2));
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['No voucher', 'BACK10 · 10% · until Dec 31, 2026']);
    await user.selectOptions(picker, id(51));
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    const create = only(fake.find('POST /v1/vendor/crm/campaigns'));
    expect(await create.clone().json()).toMatchObject({ couponId: id(51) });
  });
});
