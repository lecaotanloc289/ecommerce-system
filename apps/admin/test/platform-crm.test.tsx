import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrmCampaignSchema, type CrmCampaign, type CrmCampaignStatus, type Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from './fixtures';
import { EMPTY_PAGE, stubApi } from './vendor/fake-api';

const ulid = (suffix: string) => `01JC${suffix.padStart(22, '0')}`;
const AT = '2026-11-01T08:00:00.000Z';
const VENDOR = ulid('V9');

function campaign(id: string, name: string, status: CrmCampaignStatus): CrmCampaign {
  return CrmCampaignSchema.parse({
    id,
    name,
    status,
    audience: { segments: [], tags: [], boughtProductIds: [], lastOrderWithinDays: null },
    templateVi: 'Chào {customerName}',
    templateEn: null,
    couponId: null,
    scheduledAt: status === 'DRAFT' ? null : '2026-12-01T02:00:00.000Z',
    startedAt: null,
    completedAt: status === 'SENT' ? AT : null,
    cancelledAt: null,
    recipientCount: status === 'SENT' ? 10 : 0,
    createdAt: AT,
    stats: { sent: status === 'SENT' ? 10 : 0, skipped: 0, failed: 0, couponRedemptions: 0 },
  });
}

const SCHEDULED = campaign(ulid('CA1'), 'Spam blast', 'SCHEDULED');
const SENT = campaign(ulid('CA2'), 'Thank you all', 'SENT');

function renderAs(roles: Role[], path: string) {
  authStore.setState({ status: 'authenticated', accessToken: 'token', user: makeUser(roles) });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={createMemoryRouter(appRoutes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
}

const routes = {
  'GET /v1/platform/crm/campaigns': () => json({ items: [SCHEDULED, SENT], nextCursor: null }),
  'GET /v1/platform/vendors': () =>
    json({
      items: [
        {
          id: VENDOR,
          slug: 'shop-lan',
          displayName: 'Shop Lan',
          status: 'ACTIVE',
          suspendedReason: null,
          commissionBpsOverride: null,
          ownerId: ulid('E9'),
          ownerName: 'Lan',
          ownerEmail: null,
          createdAt: AT,
          updatedAt: AT,
          taxpayerType: 'HOUSEHOLD',
          bankAccountStatus: 'NONE',
        },
      ],
      nextCursor: null,
    }),
};

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => vi.unstubAllGlobals());

describe('platform CRM campaigns', () => {
  it('PLATFORM_STAFF lists campaigns and filters by status and shop', async () => {
    const fake = stubApi(routes);
    const user = userEvent.setup();
    renderAs(['PLATFORM_STAFF'], '/platform/crm');

    const table = await screen.findByRole('table', { name: 'CRM campaigns' });
    expect(within(table).getByText('Spam blast')).toBeTruthy();
    expect(within(table).getByText('Thank you all')).toBeTruthy();
    // Staff judge a campaign on what it says.
    expect(within(table).getByRole('columnheader', { name: 'Message' })).toBeTruthy();
    expect(within(table).getAllByText('Chào {customerName}')).toHaveLength(2);
    // Only unfinished campaigns can be stopped.
    expect(within(table).getByRole('button', { name: 'Stop Spam blast' })).toBeTruthy();
    expect(within(table).queryByRole('button', { name: 'Stop Thank you all' })).toBeNull();

    await user.selectOptions(screen.getByLabelText('Status'), 'SCHEDULED');
    await screen.findByRole('option', { name: 'Shop Lan' });
    await user.selectOptions(screen.getByLabelText('Shop'), 'Shop Lan');
    await waitFor(() => {
      const last = fake.find('GET /v1/platform/crm/campaigns').at(-1);
      const query = new URL(last?.url ?? 'http://x').searchParams;
      expect(query.get('status')).toBe('SCHEDULED');
      expect(query.get('vendorId')).toBe(VENDOR);
    });
  });

  it('stops a campaign with a required reason and an Idempotency-Key', async () => {
    let items = [SCHEDULED, SENT];
    const fake = stubApi({
      ...routes,
      'GET /v1/platform/crm/campaigns': () => json({ items, nextCursor: null }),
      [`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`]: () => {
        const cancelled: CrmCampaign = { ...SCHEDULED, status: 'CANCELLED', cancelledAt: AT };
        items = [cancelled, SENT];
        return json(cancelled);
      },
    });
    const user = userEvent.setup();
    renderAs(['PLATFORM_ADMIN'], '/platform/crm');

    await user.click(await screen.findByRole('button', { name: 'Stop Spam blast' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    expect(within(dialog).getByText('Please enter a reason.')).toBeTruthy();
    expect(fake.find(`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`)).toHaveLength(0);

    // The API needs at least 3 characters: checked before any request.
    await user.type(within(dialog).getByLabelText('Reason'), 'no');
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    expect(within(dialog).getByText('The reason needs at least 3 characters.')).toBeTruthy();
    expect(fake.find(`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`)).toHaveLength(0);

    await user.clear(within(dialog).getByLabelText('Reason'));
    await user.type(within(dialog).getByLabelText('Reason'), 'Misleading voucher offer');
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    await waitFor(() =>
      expect(fake.find(`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`)).toHaveLength(1),
    );
    const request = fake.find(`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`)[0];
    if (!request) throw new Error('cancel not sent');
    expect(await request.clone().json()).toEqual({ reason: 'Misleading voucher offer' });
    expect(request.headers.get('Idempotency-Key')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const table = screen.getByRole('table', { name: 'CRM campaigns' });
    expect(await within(table).findByText('Cancelled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop Spam blast' })).toBeNull();
  });

  it('shows an API refusal inside the stop dialog', async () => {
    stubApi({
      ...routes,
      [`POST /v1/platform/crm/campaigns/${SCHEDULED.id}/cancel`]: () =>
        json({ errorCode: 'crm.error.campaign-not-editable', params: {} }, 409),
    });
    const user = userEvent.setup();
    renderAs(['PLATFORM_STAFF'], '/platform/crm');
    await user.click(await screen.findByRole('button', { name: 'Stop Spam blast' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason'), 'Too late?');
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    expect(await within(dialog).findByText('This campaign can no longer be edited.')).toBeTruthy();
  });

  it('appears in the platform sidebar for staff', async () => {
    stubApi({ ...routes, 'GET /v1/platform/refunds': () => json(EMPTY_PAGE) });
    renderAs(['PLATFORM_STAFF'], '/platform');
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getByRole('link', { name: 'CRM campaigns' })).toBeTruthy();
  });
});
