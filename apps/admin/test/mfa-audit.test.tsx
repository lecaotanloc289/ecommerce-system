import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@repo/core';
import { accessTokenMfaState } from '@/auth/mfa';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from './fixtures';
import { EMPTY_PAGE, stubApi } from './vendor/fake-api';

const ulid = (suffix: string) => `01JC${suffix.padStart(22, '0')}`;
const AT = '2026-11-30T08:00:00.000Z';

/** An unsigned JWT-shaped token carrying `claims` (the app never verifies signatures). */
function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${part({ alg: 'HS256' })}.${part({ sub: ulid('U1'), ...claims })}.sig`;
}

function renderAs(roles: Role[], path: string, accessToken = 'token') {
  authStore.setState({ status: 'authenticated', accessToken, user: makeUser(roles) });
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

const verifiedToken = {
  accessToken: jwt({ mfa: 'verified' }),
  tokenType: 'Bearer',
  expiresIn: 900,
};

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => vi.unstubAllGlobals());

describe('accessTokenMfaState', () => {
  it('reads the mfa claim of a JWT and ignores anything unreadable', () => {
    expect(accessTokenMfaState(jwt({ mfa: 'pending' }))).toBe('pending');
    expect(accessTokenMfaState(jwt({ mfa: 'enroll' }))).toBe('enroll');
    expect(accessTokenMfaState(jwt({}))).toBeNull();
    expect(accessTokenMfaState(jwt({ mfa: 'bogus' }))).toBeNull();
    expect(accessTokenMfaState('token')).toBeNull();
    expect(accessTokenMfaState(null)).toBeNull();
  });
});

describe('2FA gate after sign-in', () => {
  it('a platform admin who must enrol scans, confirms, saves the codes, then reaches the console', async () => {
    const user = userEvent.setup();
    const fake = stubApi({
      'POST /v1/auth/mfa/enrollment': () =>
        json(
          {
            secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
            otpauthUri: 'otpauth://totp/Elma:lan%40example.com?secret=JBSWY3DPEHPK3PXP',
          },
          201,
        ),
      'POST /v1/auth/mfa/enrollment/confirm': () =>
        json({
          token: verifiedToken,
          recoveryCodes: Array.from({ length: 10 }, (_, i) =>
            `ABCDE-FGH${String(i + 2)}K`.slice(0, 11),
          ),
        }),
      'GET /v1/platform/vendor-applications': () => json(EMPTY_PAGE),
      'GET /v1/platform/refunds': () => json(EMPTY_PAGE),
      'GET /v1/platform/orders': () => json(EMPTY_PAGE),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform', jwt({ mfa: 'enroll' }));

    expect(
      await screen.findByRole('heading', { name: 'Set up two-step verification' }),
    ).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start setup' }));
    const qr = await screen.findByRole('img', { name: 'QR code for your authenticator app' });
    expect(qr.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(screen.getByText('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')).toBeTruthy();

    await user.type(screen.getByLabelText('6-digit code'), '12345');
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText(/Enter the 6 digits/)).toBeTruthy();
    expect(fake.find('POST /v1/auth/mfa/enrollment/confirm')).toHaveLength(0);

    await user.type(screen.getByLabelText('6-digit code'), '6');
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    const codes = await screen.findByRole('list', { name: 'Save your recovery codes' });
    expect(within(codes).getAllByRole('listitem')).toHaveLength(10);
    const [confirm] = fake.find('POST /v1/auth/mfa/enrollment/confirm');
    expect(await confirm?.clone().json()).toEqual({ code: '123456' });

    await user.click(screen.getByRole('button', { name: 'I have saved these codes' }));
    expect(await screen.findByRole('navigation', { name: 'Main navigation' })).toBeTruthy();
    expect(authStore.getState().accessToken).toBe(verifiedToken.accessToken);
  });

  it('a pending session enters a code; a wrong one shows the translated error', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    stubApi({
      'POST /v1/auth/mfa/verify': () => {
        attempts += 1;
        return attempts === 1
          ? json({ errorCode: 'auth.error.mfa-code-invalid', params: {} }, 422)
          : json(verifiedToken);
      },
    });
    renderAs(['CUSTOMER', 'VENDOR_OWNER'], '/vendor', jwt({ mfa: 'pending' }));

    expect(await screen.findByRole('heading', { name: 'Two-step verification' })).toBeTruthy();
    const input = screen.getByLabelText('Code from your app, or a recovery code');
    await user.type(input, 'abcde-fghjk');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(
      await screen.findByText('That code is incorrect or has already been used.'),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('navigation', { name: 'Main navigation' })).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it('a verified or unconstrained session goes straight to the console', async () => {
    stubApi({});
    renderAs(['PLATFORM_STAFF'], '/platform', jwt({ mfa: 'verified' }));
    expect(await screen.findByRole('navigation', { name: 'Main navigation' })).toBeTruthy();
  });
});

const ROW = {
  id: ulid('A1'),
  actorId: ulid('U2'),
  actorName: 'Ann Admin',
  actorEmail: 'ann@example.com',
  actorRoles: ['PLATFORM_ADMIN'],
  vendorId: null,
  action: 'platform.vendors.suspend:post',
  targetType: 'vendors',
  targetId: ulid('V1'),
  requestId: 'req-1',
  ip: '203.0.113.9',
  metadata: { method: 'POST', body: { reason: 'fake goods' } },
  createdAt: AT,
};

describe('audit log pages', () => {
  it('/platform/audit lists entries for admins and applies filters to the query', async () => {
    const user = userEvent.setup();
    const fake = stubApi({
      'GET /v1/platform/audit-logs': () => json({ items: [ROW], nextCursor: null }),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/audit');

    const table = await screen.findByRole('table', { name: 'Audit log' });
    expect(within(table).getByText('platform.vendors.suspend:post')).toBeTruthy();
    expect(within(table).getByText('ann@example.com')).toBeTruthy();
    expect(within(table).getByText('203.0.113.9')).toBeTruthy();
    expect(within(table).getByText(/fake goods/)).toBeTruthy();

    await user.type(screen.getByLabelText('Action starts with'), 'platform.vendors');
    await user.type(screen.getByLabelText('Target id'), ROW.targetId);
    await user.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => {
      const last = fake.find('GET /v1/platform/audit-logs').at(-1);
      const query = new URL(last?.url ?? 'http://x').searchParams;
      expect(query.get('action')).toBe('platform.vendors');
      expect(query.get('targetId')).toBe(ROW.targetId);
    });
  });

  it('is hidden from platform staff', async () => {
    stubApi({});
    const router = renderAs(['PLATFORM_STAFF'], '/platform/audit');
    await waitFor(() => expect(router.state.location.pathname).toBe('/platform'));
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).queryByText('Audit log')).toBeNull();
  });

  it('/vendor/audit shows the shop log to the owner, without an IP column', async () => {
    stubApi({
      'GET /v1/vendor/audit-logs': () =>
        json({
          items: [
            {
              ...ROW,
              actorEmail: null,
              ip: null,
              vendorId: ulid('V2'),
              action: 'vendor.products:post',
            },
          ],
          nextCursor: null,
        }),
    });
    renderAs(['CUSTOMER', 'VENDOR_OWNER'], '/vendor/audit');
    const table = await screen.findByRole('table', { name: 'Audit log' });
    expect(within(table).getByText('vendor.products:post')).toBeTruthy();
    expect(within(table).queryByRole('columnheader', { name: 'IP' })).toBeNull();
  });
});

describe('platform users: reset 2FA', () => {
  it('asks for a reason and sends it with an Idempotency-Key', async () => {
    const user = userEvent.setup();
    const target = ulid('U9');
    const fake = stubApi({
      'GET /v1/platform/users': () =>
        json({
          items: [
            {
              id: target,
              email: 'bao@example.com',
              name: 'Bao',
              roles: ['PLATFORM_STAFF'],
              createdAt: AT,
            },
          ],
          nextCursor: null,
        }),
      [`POST /v1/platform/users/${target}/mfa/reset`]: () => json({ revokedSessions: 2 }),
    });
    renderAs(['PLATFORM_ADMIN'], '/platform/users');

    await user.click(await screen.findByRole('button', { name: 'Reset 2FA' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Reset two-step verification for Bao',
    });
    await user.type(within(dialog).getByRole('textbox'), 'lost phone');
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));
    await waitFor(() =>
      expect(fake.find(`POST /v1/platform/users/${target}/mfa/reset`)).toHaveLength(1),
    );
    const [request] = fake.find(`POST /v1/platform/users/${target}/mfa/reset`);
    expect(request?.headers.get('Idempotency-Key')).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await request?.clone().json()).toEqual({ reason: 'lost phone' });
  });
});

describe('security page', () => {
  const SESSIONS = {
    items: [
      {
        id: ulid('S1'),
        app: 'admin',
        createdAt: AT,
        lastUsedAt: AT,
        ip: '203.0.113.1',
        userAgent: 'Laptop/1',
        mfaVerified: true,
        current: true,
      },
      {
        id: ulid('S2'),
        app: 'web',
        createdAt: AT,
        lastUsedAt: AT,
        ip: null,
        userAgent: 'Phone/2',
        mfaVerified: false,
        current: false,
      },
    ],
  };

  it('lists sessions, signs out another one and every other one', async () => {
    const user = userEvent.setup();
    const fake = stubApi({
      'GET /v1/auth/mfa': () =>
        json({ enabled: false, verified: false, required: false, recoveryCodesRemaining: 0 }),
      'GET /v1/me/sessions': () => json(SESSIONS),
      [`DELETE /v1/me/sessions/${ulid('S2')}`]: () => new Response(null, { status: 204 }),
      'POST /v1/me/sessions/revoke-all': () => json({ revoked: 1 }),
    });
    renderAs(['CUSTOMER', 'VENDOR_OWNER'], '/security');

    expect(await screen.findByText('Phone/2')).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Signed-in sessions' });
    expect(within(list).getByText('This session')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn on two-step verification' })).toBeTruthy();

    await user.click(within(list).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(fake.find(`DELETE /v1/me/sessions/${ulid('S2')}`)).toHaveLength(1));
    expect(
      fake.find(`DELETE /v1/me/sessions/${ulid('S2')}`)[0]?.headers.get('Idempotency-Key'),
    ).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Sign out of all other sessions' }));
    await waitFor(() => expect(fake.find('POST /v1/me/sessions/revoke-all')).toHaveLength(1));
  });

  it('with 2FA on: shows the remaining codes and turns it off with a code', async () => {
    const user = userEvent.setup();
    const fake = stubApi({
      'GET /v1/auth/mfa': () =>
        json({ enabled: true, verified: true, required: true, recoveryCodesRemaining: 7 }),
      'GET /v1/me/sessions': () => json({ items: [] }),
      'POST /v1/auth/mfa/disable': () => new Response(null, { status: 204 }),
    });
    renderAs(['PLATFORM_ADMIN'], '/security', jwt({ mfa: 'verified' }));

    expect(await screen.findByText('On — 7 recovery codes left.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    const dialog = await screen.findByRole('dialog', { name: 'Turn off two-step verification' });
    await user.type(within(dialog).getByRole('textbox'), '654321');
    await user.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(fake.find('POST /v1/auth/mfa/disable')).toHaveLength(1));
    const [request] = fake.find('POST /v1/auth/mfa/disable');
    expect(await request?.clone().json()).toEqual({ code: '654321' });
  });
});

describe('handleMfaRequiredError', () => {
  it('restores the session once per token when the API asks for the second factor', async () => {
    const { handleMfaRequiredError } = await import('@/auth/mfa');
    const { ApiError } = await import('@/lib/api-error');
    const restoreSession = vi.fn(() => Promise.resolve());
    authStore.setState({ accessToken: 'stale-token', restoreSession });
    const refused = new ApiError(403, 'auth.error.mfa-required', { reason: 'enrollment-required' });

    handleMfaRequiredError(new ApiError(403, 'common.error.forbidden'));
    expect(restoreSession).not.toHaveBeenCalled();
    handleMfaRequiredError(refused);
    handleMfaRequiredError(refused);
    expect(restoreSession).toHaveBeenCalledTimes(1);
    authStore.setState({ accessToken: 'fresh-token' });
    handleMfaRequiredError(refused);
    expect(restoreSession).toHaveBeenCalledTimes(2);
  });
});
