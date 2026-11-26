import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrmCampaignSchema, type CrmCampaign, type Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from '../fixtures';
import { EMPTY_PAGE, stubApi, type Handler } from './fake-api';

/** A valid ULID ending in `suffix` (Crockford base32: no I, L, O, U). */
const ulid = (suffix: string) => `01JC${suffix.padStart(22, '0')}`;

const CUSTOMER_ID = ulid('C1');
const CAMPAIGN_ID = ulid('CA1');
const NOTE_ID = ulid('N1');
const AT = '2026-11-01T08:00:00.000Z';

const SUMMARY = {
  customerId: CUSTOMER_ID,
  name: 'Minh Trần',
  avatarUrl: null,
  province: 'Hà Nội',
  orderCount: 3,
  firstOrderAt: '2026-09-01T08:00:00.000Z',
  lastOrderAt: AT,
  spend: [{ amount: 450000, currency: 'VND' }],
  segment: 'RETURNING',
  tags: ['regular'],
  marketingOptIn: true,
};

const DETAIL = {
  ...SUMMARY,
  serviceOptOut: false,
  recentOrders: [
    {
      subOrderId: ulid('S1'),
      orderId: ulid('R1'),
      status: 'COMPLETED',
      createdAt: AT,
      total: { amount: 150000, currency: 'VND' },
      itemTitles: ['Tai nghe Bluetooth'],
    },
  ],
  reviews: [{ productId: ulid('P1'), rating: 5, body: 'Rất tốt', createdAt: AT }],
  notes: [{ id: NOTE_ID, authorName: 'Lan', body: 'Prefers morning delivery', createdAt: AT }],
};

const AUTOMATIONS = [
  ['THANK_YOU', 'SERVICE', 1],
  ['REVIEW_REQUEST', 'SERVICE', 3],
  ['REORDER_REMINDER', 'MARKETING', 30],
].map(([kind, messageKind, delayDays]) => ({
  kind,
  messageKind,
  isEnabled: false,
  delayDays,
  templateVi: null,
  templateEn: null,
  couponId: null,
  updatedAt: AT,
}));

function campaign(overrides: Partial<CrmCampaign> = {}): CrmCampaign {
  return CrmCampaignSchema.parse({
    id: CAMPAIGN_ID,
    name: 'Tết sale',
    status: 'DRAFT',
    audience: { segments: ['VIP'], tags: [], boughtProductIds: [], lastOrderWithinDays: null },
    templateVi: 'Chào {customerName}, {shopName} có ưu đãi Tết!',
    templateEn: null,
    couponId: null,
    scheduledAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    recipientCount: 0,
    createdAt: AT,
    stats: { sent: 0, skipped: 0, failed: 0, couponRedemptions: 0 },
    ...overrides,
  });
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

const BASE: Record<string, Handler> = {
  'GET /v1/vendor/sub-orders': () => json(EMPTY_PAGE),
  'GET /v1/vendor/products': () => json(EMPTY_PAGE),
  'GET /v1/vendor/crm/customers': () => json({ items: [SUMMARY], nextCursor: null }),
  [`GET /v1/vendor/crm/customers/${CUSTOMER_ID}`]: () => json(DETAIL),
  'GET /v1/vendor/crm/automations': () => json(AUTOMATIONS),
  'GET /v1/vendor/crm/segments': () =>
    json({
      segments: ['NEW', 'RETURNING', 'VIP', 'AT_RISK', 'LAPSED'].map((segment, i) => ({
        segment,
        customers: i + 1,
        marketingOptedIn: i,
      })),
      totalCustomers: 15,
    }),
  'GET /v1/vendor/crm/campaigns': () => json({ items: [campaign()], nextCursor: null }),
};

/** Query of the last request to `route`, as a plain object. */
function lastQuery(fake: ReturnType<typeof stubApi>, route: string): Record<string, string> {
  const request = fake.find(route).at(-1);
  if (!request) throw new Error(`${route} was not requested`);
  return Object.fromEntries(new URL(request.url).searchParams);
}

function only(list: Request[]): Request {
  expect(list).toHaveLength(1);
  const request = list[0];
  if (!request) throw new Error('no request');
  return request;
}

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => vi.unstubAllGlobals());

describe('vendor CRM — customers', () => {
  it('lists customers without contact details and filters by segment, search and tag', async () => {
    const fake = stubApi(BASE);
    const user = userEvent.setup();
    renderAs(['VENDOR_STAFF'], '/vendor/crm');

    const table = await screen.findByRole('table');
    expect(within(table).getByRole('link', { name: 'Minh Trần' })).toBeTruthy();
    expect(within(table).getByText('Returning')).toBeTruthy();
    expect(within(table).getByText('Hà Nội')).toBeTruthy();
    expect(document.body.textContent).not.toContain('@');

    await user.selectOptions(screen.getByLabelText('Segment'), 'VIP');
    await waitFor(() =>
      expect(lastQuery(fake, 'GET /v1/vendor/crm/customers')['segment']).toBe('VIP'),
    );

    await user.type(screen.getByRole('searchbox', { name: 'Name or customer ID' }), 'Minh{Enter}');
    await waitFor(() => expect(lastQuery(fake, 'GET /v1/vendor/crm/customers')['q']).toBe('Minh'));

    await user.type(screen.getByRole('searchbox', { name: 'Filter by tag' }), ' Regular {Enter}');
    await waitFor(() => {
      const query = lastQuery(fake, 'GET /v1/vendor/crm/customers');
      expect(query['tag']).toBe('regular');
      expect(query['segment']).toBe('VIP');
      expect(query['q']).toBe('Minh');
    });
  });

  it('the segments page links to the filtered customer list', async () => {
    const fake = stubApi(BASE);
    const user = userEvent.setup();
    renderAs(['VENDOR_STAFF'], '/vendor/crm/segments');
    expect(await screen.findByText('Total customers: 15')).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'View At risk customers' }));
    await waitFor(() =>
      expect(lastQuery(fake, 'GET /v1/vendor/crm/customers')['segment']).toBe('AT_RISK'),
    );
  });

  it('shows the customer detail and saves tags and a note (staff allowed)', async () => {
    const fake = stubApi({
      ...BASE,
      [`PUT /v1/vendor/crm/customers/${CUSTOMER_ID}/tags`]: async (request) =>
        json(await request.clone().json()),
      [`POST /v1/vendor/crm/customers/${CUSTOMER_ID}/notes`]: () =>
        json({ id: ulid('N2'), authorName: 'Lan', body: 'Gift wrap', createdAt: AT }, 201),
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_STAFF'], `/vendor/crm/customers/${CUSTOMER_ID}`);

    expect(await screen.findByRole('heading', { name: 'Minh Trần' })).toBeTruthy();
    expect(screen.getByText('Tai nghe Bluetooth')).toBeTruthy();
    expect(screen.getByText('Rất tốt')).toBeTruthy();
    expect(screen.getByText('Prefers morning delivery')).toBeTruthy();

    await user.type(screen.getByLabelText('New tag'), 'VIP HN');
    await user.click(screen.getByRole('button', { name: 'Add tag' }));
    await user.click(screen.getByRole('button', { name: 'Remove tag regular' }));
    await user.click(screen.getByRole('button', { name: 'Save tags' }));
    const put = only(fake.find(`PUT /v1/vendor/crm/customers/${CUSTOMER_ID}/tags`));
    expect(await put.clone().json()).toEqual({ tags: ['vip hn'] });
    expect(put.headers.get('Idempotency-Key')).toBeTruthy();

    await user.type(screen.getByLabelText('New note'), '  Gift wrap  ');
    await user.click(screen.getByRole('button', { name: 'Add note' }));
    const post = only(fake.find(`POST /v1/vendor/crm/customers/${CUSTOMER_ID}/notes`));
    expect(await post.clone().json()).toEqual({ body: 'Gift wrap' });
    expect(post.headers.get('Idempotency-Key')).toBeTruthy();
  });
});

describe('vendor CRM — automations', () => {
  it('the owner saves an automation with an Idempotency-Key', async () => {
    const fake = stubApi({
      ...BASE,
      'PUT /v1/vendor/crm/automations/THANK_YOU': async (request) =>
        json({ ...AUTOMATIONS[0], ...((await request.clone().json()) as object), updatedAt: AT }),
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_OWNER'], '/vendor/crm/automations');

    const card = await screen.findByRole('region', { name: 'Thank-you message' });
    await user.click(within(card).getByRole('switch', { name: 'Enable Thank-you message' }));
    const delay = within(card).getByLabelText('Send after (days)');
    await user.clear(delay);
    await user.type(delay, '9');
    await user.click(within(card).getByRole('button', { name: 'Save Thank-you message' }));
    expect(within(card).getByText('Enter a whole number from 0 to 7.')).toBeTruthy();
    expect(fake.find('PUT /v1/vendor/crm/automations/THANK_YOU')).toHaveLength(0);

    await user.clear(delay);
    await user.type(delay, '2');
    await user.type(within(card).getByLabelText('Message (Vietnamese)'), 'Cảm ơn {{customerName}!');
    await user.click(within(card).getByRole('button', { name: 'Save Thank-you message' }));
    const put = only(fake.find('PUT /v1/vendor/crm/automations/THANK_YOU'));
    expect(await put.clone().json()).toEqual({
      isEnabled: true,
      delayDays: 2,
      templateVi: 'Cảm ơn {customerName}!',
      templateEn: null,
      couponId: null,
    });
    expect(put.headers.get('Idempotency-Key')).toBeTruthy();
  });

  it('rejects a link in a template before sending, with the domain error text', async () => {
    const fake = stubApi(BASE);
    const user = userEvent.setup();
    renderAs(['VENDOR_OWNER'], '/vendor/crm/automations');
    const card = await screen.findByRole('region', { name: 'Review request' });
    await user.type(within(card).getByLabelText('Message (English)'), 'Review at https://x.co');
    await user.click(within(card).getByRole('button', { name: 'Save Review request' }));
    expect(within(card).getByText('Links are not allowed in messages to customers.')).toBeTruthy();
    expect(fake.find('PUT /v1/vendor/crm/automations/REVIEW_REQUEST')).toHaveLength(0);
  });

  it('staff see the automations read-only, without save buttons', async () => {
    stubApi(BASE);
    renderAs(['VENDOR_STAFF'], '/vendor/crm/automations');
    const card = await screen.findByRole('region', { name: 'Reorder reminder' });
    expect(screen.getByText('Only the shop owner can change automations.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(within(card).getByLabelText('Send after (days)').matches(':disabled')).toBe(true);
    expect(within(card).getByRole('switch')).toHaveProperty('disabled', true);
  });
});

describe('vendor CRM — campaigns', () => {
  it('owner creates a draft, previews it and schedules it now', async () => {
    let current = campaign({ name: 'Year end', audience: campaign().audience });
    const fake = stubApi({
      ...BASE,
      'POST /v1/vendor/crm/campaigns': async (request) => {
        const body = (await request.clone().json()) as object;
        current = { ...current, ...body };
        return json(current, 201);
      },
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(current),
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/preview`]: () =>
        json({
          matchedCustomers: 12,
          eligibleRecipients: 7,
          sample: { vi: 'Chào Minh, Shop Lan có ưu đãi!', en: 'Chào Minh, Shop Lan có ưu đãi!' },
        }),
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/schedule`]: () => {
        current = { ...current, status: 'SCHEDULED' };
        return json(current);
      },
    });
    const user = userEvent.setup();
    const router = renderAs(['VENDOR_OWNER'], '/vendor/crm/campaigns');

    await user.click(await screen.findByRole('link', { name: 'New campaign' }));
    await user.type(await screen.findByLabelText('Name'), 'Year end');
    await user.click(screen.getByRole('checkbox', { name: 'VIP' }));
    await user.click(screen.getByRole('checkbox', { name: 'New' }));
    await user.type(screen.getByLabelText('Tags'), 'regular, Gift');
    await user.type(screen.getByLabelText('Ordered within the last (days)'), '90');
    await user.type(
      screen.getByLabelText('Message (Vietnamese)'),
      'Chào {{customerName}, {{shopName} có ưu đãi!',
    );
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    const create = only(fake.find('POST /v1/vendor/crm/campaigns'));
    expect(await create.clone().json()).toEqual({
      name: 'Year end',
      audience: {
        segments: ['NEW', 'VIP'],
        tags: ['regular', 'gift'],
        boughtProductIds: [],
        lastOrderWithinDays: 90,
      },
      templateVi: 'Chào {customerName}, {shopName} có ưu đãi!',
      templateEn: null,
      couponId: null,
    });
    expect(create.headers.get('Idempotency-Key')).toBeTruthy();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/vendor/crm/campaigns/${CAMPAIGN_ID}`),
    );

    await user.click(await screen.findByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('12')).toBeTruthy();
    expect(screen.getByText('7')).toBeTruthy();
    expect(screen.getAllByText('Chào Minh, Shop Lan có ưu đãi!')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Schedule' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Schedule' }));
    const schedule = only(fake.find(`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/schedule`));
    expect(await schedule.clone().json()).toEqual({ scheduledAt: null });
    expect(schedule.headers.get('Idempotency-Key')).toBeTruthy();
    expect(await screen.findByText('Scheduled')).toBeTruthy();
    // Not a draft any more: read-only form, no preview / schedule.
    expect(screen.getByText('Only drafts can be edited.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Schedule' })).toBeNull();
  });

  it('shows a schedule refusal from the API inside the dialog', async () => {
    stubApi({
      ...BASE,
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(campaign()),
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/schedule`]: () =>
        json({ errorCode: 'crm.error.empty-audience', params: {} }, 422),
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_OWNER'], `/vendor/crm/campaigns/${CAMPAIGN_ID}`);
    await user.click(await screen.findByRole('button', { name: 'Schedule' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Send at a chosen time' }));
    await user.click(within(dialog).getByRole('button', { name: 'Schedule' }));
    expect(within(dialog).getByText('Pick a time within the next 30 days.')).toBeTruthy();
    await user.click(within(dialog).getByRole('radio', { name: 'Send now' }));
    await user.click(within(dialog).getByRole('button', { name: 'Schedule' }));
    expect(await within(dialog).findByText('No customers match this audience.')).toBeTruthy();
  });

  it('shows the weekly limit (429) at once, without retrying the schedule', async () => {
    const fake = stubApi({
      ...BASE,
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(campaign()),
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/schedule`]: () =>
        json({ errorCode: 'crm.error.campaign-limit-reached', params: { limit: 2 } }, 429),
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_OWNER'], `/vendor/crm/campaigns/${CAMPAIGN_ID}`);
    await user.click(await screen.findByRole('button', { name: 'Schedule' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Schedule' }));
    expect(
      await within(dialog).findByText(
        'You have reached the campaign limit for this week. Please try again next week.',
      ),
    ).toBeTruthy();
    expect(fake.find(`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/schedule`)).toHaveLength(1);
  });

  it('drops a shown preview once the draft is saved with new content', async () => {
    let current = campaign();
    stubApi({
      ...BASE,
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(current),
      [`PUT /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: async (request) => {
        current = { ...current, ...((await request.clone().json()) as object) };
        return json(current);
      },
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/preview`]: () =>
        json({ matchedCustomers: 12, eligibleRecipients: 7, sample: { vi: 'Chào', en: 'Hi' } }),
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_STAFF'], `/vendor/crm/campaigns/${CAMPAIGN_ID}`);
    await user.click(await screen.findByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('Matching customers')).toBeTruthy();

    await user.click(screen.getByRole('checkbox', { name: 'New' }));
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(screen.queryByText('Matching customers')).toBeNull());
    expect(screen.getByRole('button', { name: 'Preview' })).toBeTruthy();
  });

  it('owner cancels a scheduled campaign', async () => {
    let current = campaign({ status: 'SCHEDULED', scheduledAt: '2026-12-01T02:00:00.000Z' });
    const fake = stubApi({
      ...BASE,
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(current),
      [`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/cancel`]: () => {
        current = { ...current, status: 'CANCELLED', cancelledAt: AT };
        return json(current);
      },
    });
    const user = userEvent.setup();
    renderAs(['VENDOR_OWNER'], `/vendor/crm/campaigns/${CAMPAIGN_ID}`);
    await user.click(await screen.findByRole('button', { name: 'Cancel campaign' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel campaign' }));
    const cancel = only(fake.find(`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/cancel`));
    expect(cancel.headers.get('Idempotency-Key')).toBeTruthy();
    expect(await screen.findByText('Cancelled', { selector: 'div,span' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel campaign' })).toBeNull();
  });

  it('staff can preview a draft but get no schedule / cancel actions', async () => {
    const fake = stubApi({
      ...BASE,
      [`GET /v1/vendor/crm/campaigns/${CAMPAIGN_ID}`]: () => json(campaign()),
    });
    renderAs(['VENDOR_STAFF'], `/vendor/crm/campaigns/${CAMPAIGN_ID}`);
    expect(await screen.findByRole('button', { name: 'Preview' })).toBeTruthy();
    expect(screen.getByText('Only the shop owner can schedule or cancel campaigns.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Schedule' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel campaign' })).toBeNull();
    // Staff may still edit the draft.
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeTruthy();
    expect(fake.find(`POST /v1/vendor/crm/campaigns/${CAMPAIGN_ID}/preview`)).toHaveLength(0);
  });

  it('lists campaigns with their delivery stats', async () => {
    stubApi({
      ...BASE,
      'GET /v1/vendor/crm/campaigns': () =>
        json({
          items: [
            campaign({
              status: 'SENT',
              recipientCount: 40,
              stats: { sent: 38, skipped: 1, failed: 1, couponRedemptions: 5 },
            }),
          ],
          nextCursor: null,
        }),
    });
    renderAs(['VENDOR_STAFF'], '/vendor/crm/campaigns');
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('link', { name: 'Tết sale' })).toBeTruthy();
    expect(within(table).getByText('38 / 1 / 1')).toBeTruthy();
    expect(within(table).getByText('Sent')).toBeTruthy();
  });
});

describe('vendor CRM — navigation', () => {
  it('owner and staff both see the CRM link', async () => {
    stubApi(BASE);
    renderAs(['VENDOR_STAFF'], '/vendor');
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getByRole('link', { name: 'CRM' })).toBeTruthy();
  });
});
