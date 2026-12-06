import { TokenService } from '../../src/auth/token.service';
import { createTestApp, makeUser, type TestApp } from '../support';

/** `/v1/me/sessions` over the Redis session index + `revokeAllForUser`. */
describe('Login sessions', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  /** Starts a session and refreshes it once (as a browser would), returning its header + cookie. */
  async function login(user: { id: string }, app: 'web' | 'admin', userAgent = 'TestBrowser/1.0') {
    const refreshToken = await t.app.get(TokenService).startSession(user.id, app);
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      cookies: { refresh_token: refreshToken },
      headers: { 'user-agent': userAgent },
    });
    expect(res.statusCode).toBe(200);
    return {
      header: { authorization: `Bearer ${res.json<{ accessToken: string }>().accessToken}` },
      cookie: res.cookies.find((c) => c.name === 'refresh_token')?.value ?? '',
    };
  }

  const refreshWith = (cookie: string) =>
    t.app.inject({ method: 'POST', url: '/v1/auth/refresh', cookies: { refresh_token: cookie } });

  type SessionItem = { id: string; app: string; current: boolean; userAgent: string | null };

  it('lists own sessions of both apps with the current one marked', async () => {
    const user = await makeUser(t.db, { roles: ['CUSTOMER'] });
    const other = await makeUser(t.db);
    await login(user, 'web', 'Phone/2');
    const admin = await login(user, 'admin', 'Laptop/1');
    await login(other, 'web');

    const res = await t.app.inject({
      method: 'GET',
      url: '/v1/me/sessions',
      headers: admin.header,
    });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: SessionItem[] }>().items;
    expect(items).toHaveLength(2);
    expect(items.filter((s) => s.current)).toEqual([
      expect.objectContaining({ app: 'admin', userAgent: 'Laptop/1', mfaVerified: false }),
    ]);
    expect(items.find((s) => !s.current)).toMatchObject({ app: 'web', userAgent: 'Phone/2' });
    expect(items[0]).toMatchObject({
      createdAt: expect.any(String),
      lastUsedAt: expect.any(String),
      ip: expect.any(String),
    });
  });

  it('revokes one own session; another user’s session id is 404', async () => {
    const user = await makeUser(t.db);
    const intruder = await makeUser(t.db);
    const phone = await login(user, 'web');
    const laptop = await login(user, 'web');
    const items = (
      await t.app.inject({ method: 'GET', url: '/v1/me/sessions', headers: laptop.header })
    ).json<{ items: SessionItem[] }>().items;
    const phoneId = items.find((s) => !s.current)?.id ?? '';

    const foreign = await t.app.inject({
      method: 'DELETE',
      url: `/v1/me/sessions/${phoneId}`,
      headers: {
        ...(await login(intruder, 'web')).header,
        'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0S01',
      },
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ errorCode: 'auth.error.session-not-found' });

    const ok = await t.app.inject({
      method: 'DELETE',
      url: `/v1/me/sessions/${phoneId}`,
      headers: { ...laptop.header, 'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0S02' },
    });
    expect(ok.statusCode).toBe(204);
    expect((await refreshWith(phone.cookie)).json()).toMatchObject({
      errorCode: 'auth.error.refresh-revoked',
    });
    expect((await refreshWith(laptop.cookie)).statusCode).toBe(200);
    await expect(
      t.db.auditLog.count({ where: { action: 'session.revoke', targetId: phoneId } }),
    ).resolves.toBe(1);
  });

  it('revoke-all signs out every other session and keeps this one', async () => {
    const user = await makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_ADMIN'] });
    const a = await login(user, 'web');
    const b = await login(user, 'admin');
    const current = await login(user, 'admin');

    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/me/sessions/revoke-all',
      headers: { ...current.header, 'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0S03' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: 2 });
    for (const dead of [a, b]) {
      expect((await refreshWith(dead.cookie)).statusCode).toBe(401);
    }
    expect((await refreshWith(current.cookie)).statusCode).toBe(200);
    await expect(t.db.auditLog.count({ where: { action: 'session.revoke-all' } })).resolves.toBe(1);
  });

  it('revoke-all with a token that names no session refuses (401) instead of signing out everything', async () => {
    const user = await makeUser(t.db);
    const session = await login(user, 'web');
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/me/sessions/revoke-all',
      headers: { ...(await t.authHeader(user)), 'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0S04' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ errorCode: 'auth.error.token-invalid' });
    expect((await refreshWith(session.cookie)).statusCode).toBe(200);
  });

  it('TokenService.revokeAllForUser (for account bans) ends every session of the user', async () => {
    const user = await makeUser(t.db);
    const bystander = await makeUser(t.db);
    const sessions = [await login(user, 'web'), await login(user, 'admin')];
    const safe = await login(bystander, 'web');

    await expect(t.app.get(TokenService).revokeAllForUser(user.id)).resolves.toBe(2);
    for (const session of sessions) {
      expect((await refreshWith(session.cookie)).statusCode).toBe(401);
    }
    expect((await refreshWith(safe.cookie)).statusCode).toBe(200);
  });
});
