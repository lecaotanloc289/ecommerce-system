import { TokenService } from '../../src/auth/token.service';
import { totpCode } from '../../src/mfa/totp';
import { buildOpenApiDocument } from '../../src/openapi/openapi';
import { createTestApp, makeUser, makeVendor, type TestApp } from '../support';

/** Admin TOTP 2FA (decision G9) on the real stack: Postgres, Redis, guards, interceptors. */

type Header = { authorization: string };
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** The TOTP code of `secret` at now + `offsetSeconds` (±30 s = the neighbouring time step). */
const codeAt = (secret: string, offsetSeconds = 0) =>
  totpCode(secret, nowSeconds() + offsetSeconds);

function bearer(accessToken: string): Header {
  return { authorization: `Bearer ${accessToken}` };
}

/** A real `admin` login session: refresh JWT + the access token its first refresh mints. */
async function adminLogin(t: TestApp, user: { id: string }) {
  const refreshToken = await t.app.get(TokenService).startSession(user.id, 'admin');
  const res = await t.app.inject({
    method: 'POST',
    url: '/v1/auth/refresh',
    cookies: { refresh_token: refreshToken },
  });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === 'refresh_token')?.value ?? '';
  return { header: bearer(res.json<{ accessToken: string }>().accessToken), cookie };
}

async function refresh(t: TestApp, cookie: string) {
  return t.app.inject({
    method: 'POST',
    url: '/v1/auth/refresh',
    cookies: { refresh_token: cookie },
  });
}

async function claimsOf(t: TestApp, header: Header) {
  return t.app.get(TokenService).verifyAccessToken(header.authorization.slice('Bearer '.length));
}

/** Enrols `header`'s user: returns the secret, recovery codes and the verified header. */
async function enrol(t: TestApp, header: Header, confirmOffset = 0) {
  const started = await t.app.inject({
    method: 'POST',
    url: '/v1/auth/mfa/enrollment',
    headers: header,
  });
  expect(started.statusCode).toBe(201);
  const { secret, otpauthUri } = started.json<{ secret: string; otpauthUri: string }>();
  expect(otpauthUri).toMatch(/^otpauth:\/\/totp\//);
  const confirmed = await t.app.inject({
    method: 'POST',
    url: '/v1/auth/mfa/enrollment/confirm',
    headers: header,
    payload: { code: await codeAt(secret, confirmOffset) },
  });
  expect(confirmed.statusCode).toBe(200);
  const body = confirmed.json<{ token: { accessToken: string }; recoveryCodes: string[] }>();
  return { secret, recoveryCodes: body.recoveryCodes, header: bearer(body.token.accessToken) };
}

function verify(t: TestApp, header: Header, code: string) {
  return t.app.inject({
    method: 'POST',
    url: '/v1/auth/mfa/verify',
    headers: header,
    payload: { code },
  });
}

describe('Admin 2FA (ADMIN_MFA_REQUIRED off — default outside production)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  it('enrol → confirm: factor on, session verified, 10 recovery codes, secret encrypted at rest', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const session = await adminLogin(t, admin);
    const { secret, recoveryCodes, header } = await enrol(t, session.header);

    expect(recoveryCodes).toHaveLength(10);
    expect(recoveryCodes[0]).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    expect(await claimsOf(t, header)).toMatchObject({ mfa: 'verified' });
    const status = await t.app.inject({ method: 'GET', url: '/v1/auth/mfa', headers: header });
    expect(status.json()).toEqual({
      enabled: true,
      verified: true,
      required: true,
      recoveryCodesRemaining: 10,
    });

    const factor = await t.db.mfaFactor.findUniqueOrThrow({ where: { userId: admin.id } });
    expect(factor.secretEncrypted).not.toContain(secret);
    expect(factor.secretEncrypted).toMatch(/^v1\./);
    const stored = await t.db.mfaRecoveryCode.findMany({ where: { userId: admin.id } });
    expect(stored.map((row) => row.codeHash)).not.toContain(recoveryCodes[0]?.replace('-', ''));

    // the session keeps the claim across refreshes
    const refreshed = await refresh(t, session.cookie);
    expect(
      await claimsOf(t, bearer(refreshed.json<{ accessToken: string }>().accessToken)),
    ).toMatchObject({ mfa: 'verified' });
    // audit trail
    const actions = await t.db.auditLog.findMany({
      where: { actorId: admin.id },
      select: { action: true },
    });
    expect(actions.map((a) => a.action)).toContain('mfa.enable');
  });

  it('TOTP window: the neighbouring step is accepted, two steps away is not', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const session = await adminLogin(t, admin);
    const started = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/enrollment',
      headers: session.header,
    });
    const { secret } = started.json<{ secret: string }>();
    const confirm = async (offset: number) =>
      t.app.inject({
        method: 'POST',
        url: '/v1/auth/mfa/enrollment/confirm',
        headers: session.header,
        payload: { code: await codeAt(secret, offset) },
      });

    expect((await confirm(-90)).json()).toMatchObject({ errorCode: 'auth.error.mfa-code-invalid' });
    expect((await confirm(-60)).statusCode).toBe(422);
    expect((await confirm(-30)).statusCode).toBe(200);
  });

  it('a code is used once: the same code in another session is refused, a later step passes', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { secret } = await enrol(t, (await adminLogin(t, admin)).header, -30);

    const second = await adminLogin(t, admin);
    expect(await claimsOf(t, second.header)).toMatchObject({ mfa: 'pending' });
    const code = await codeAt(secret);
    const ok = await verify(t, second.header, code);
    expect(ok.statusCode).toBe(200);
    expect(await claimsOf(t, bearer(ok.json<{ accessToken: string }>().accessToken))).toMatchObject(
      {
        mfa: 'verified',
      },
    );

    const third = await adminLogin(t, admin);
    const replay = await verify(t, third.header, code);
    expect(replay.statusCode).toBe(422);
    expect(replay.json()).toMatchObject({ errorCode: 'auth.error.mfa-code-invalid' });
    expect((await verify(t, third.header, await codeAt(secret, 30))).statusCode).toBe(200);
  });

  it('recovery codes work once each (any case / without the hyphen)', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { recoveryCodes } = await enrol(t, (await adminLogin(t, admin)).header);
    const [first = ''] = recoveryCodes;

    const session = await adminLogin(t, admin);
    expect((await verify(t, session.header, first.toLowerCase().replace('-', ''))).statusCode).toBe(
      200,
    );
    const again = await adminLogin(t, admin);
    expect((await verify(t, again.header, first)).statusCode).toBe(422);

    const status = await t.app.inject({
      method: 'GET',
      url: '/v1/auth/mfa',
      headers: again.header,
    });
    expect(status.json()).toMatchObject({
      enabled: true,
      verified: false,
      recoveryCodesRemaining: 9,
    });
  });

  it('locks the factor after 5 wrong codes, even for the right code, and audits the lock', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { secret } = await enrol(t, (await adminLogin(t, admin)).header, -30);
    const session = await adminLogin(t, admin);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await verify(t, session.header, '000000');
      expect(res.json()).toMatchObject({ errorCode: 'auth.error.mfa-code-invalid' });
    }
    const locked = await verify(t, session.header, await codeAt(secret));
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({
      errorCode: 'auth.error.mfa-locked',
      params: { retryAfterSeconds: expect.any(Number) },
    });
    await expect(
      t.db.auditLog.count({ where: { action: 'mfa.locked', targetId: admin.id } }),
    ).resolves.toBe(1);
    // the lock clears with its Redis keys (15 min in production)
    await t.redis.del(...(await t.redis.keys(`auth:mfa:fail:${admin.id}*`)));
    expect((await verify(t, session.header, await codeAt(secret))).statusCode).toBe(200);
  });

  it('a first-factor-only session that burns its attempts locks itself, not the real admin', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { secret } = await enrol(t, (await adminLogin(t, admin)).header, -30);
    const attacker = await adminLogin(t, admin);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await verify(t, attacker.header, '000000')).statusCode).toBe(422);
    }
    expect((await verify(t, attacker.header, '000000')).statusCode).toBe(429);
    await expect(
      t.db.auditLog.findFirstOrThrow({ where: { action: 'mfa.locked' } }),
    ).resolves.toMatchObject({ metadata: expect.objectContaining({ scope: 'session' }) });

    // the real admin signs in on a new device and passes the factor
    const real = await adminLogin(t, admin);
    expect((await verify(t, real.header, await codeAt(secret))).statusCode).toBe(200);
  });

  it('a per-user ceiling bounds guesses over many sessions; a verified session is not locked by it', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const enrolled = await enrol(t, (await adminLogin(t, admin)).header, -30);
    for (const session of [await adminLogin(t, admin), await adminLogin(t, admin)]) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect((await verify(t, session.header, '000000')).statusCode).toBe(422);
      }
    }
    const fresh = await adminLogin(t, admin);
    const locked = await verify(t, fresh.header, await codeAt(enrolled.secret));
    expect(locked.statusCode).toBe(429);
    await expect(
      t.db.auditLog.count({
        where: { action: 'mfa.locked', metadata: { path: ['scope'], equals: 'user' } },
      }),
    ).resolves.toBe(1);

    // the session that already passed the factor keeps working (own counter only)
    const regenerated = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/recovery-codes',
      headers: enrolled.header,
      payload: { code: enrolled.recoveryCodes[0] },
    });
    expect(regenerated.statusCode).toBe(200);
  });

  it('parallel guesses cannot get past the lock: at most 5 codes are checked', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    await enrol(t, (await adminLogin(t, admin)).header, -30);
    const session = await adminLogin(t, admin);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => verify(t, session.header, String(100000 + i))),
    );
    const statuses = results.map((res) => res.statusCode);
    expect(statuses.filter((status) => status === 422)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(7);
  });

  it('after disable + re-enrol, older sessions must pass the new factor again', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const laptop = await adminLogin(t, admin);
    const { secret, header } = await enrol(t, laptop.header, -30);
    const disabled = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/disable',
      headers: { ...header, 'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0K20' },
      payload: { code: await codeAt(secret) },
    });
    expect(disabled.statusCode).toBe(204);

    const phone = await adminLogin(t, admin);
    await enrol(t, phone.header, 30);
    const refreshed = await refresh(t, laptop.cookie);
    expect(
      (await claimsOf(t, bearer(refreshed.json<{ accessToken: string }>().accessToken))).mfa,
    ).toBe('pending');
  });

  it('an opt-in factor (shop owner) is enforced on vendor routes until the session verifies', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const session = await adminLogin(t, owner);
    const staffList = (header: Header) =>
      t.app.inject({ method: 'GET', url: '/v1/vendor/staff', headers: header });
    expect((await staffList(session.header)).statusCode).toBe(200);

    const { secret, header } = await enrol(t, session.header, -30);
    expect((await staffList(header)).statusCode).toBe(200);

    const other = await adminLogin(t, owner);
    const blocked = await staffList(other.header);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({
      errorCode: 'auth.error.mfa-required',
      params: { reason: 'verification-required' },
    });
    // customer-facing routes and the MFA screens stay open
    expect(
      (await t.app.inject({ method: 'GET', url: '/v1/auth/me', headers: other.header })).statusCode,
    ).toBe(200);
    const ok = await verify(t, other.header, await codeAt(secret));
    expect(
      (await staffList(bearer(ok.json<{ accessToken: string }>().accessToken))).statusCode,
    ).toBe(200);
    expect(vendor.id).toBeTruthy();
  });

  it('a pending session cannot list / revoke the real sessions nor presign shop uploads', async () => {
    const { owner } = await makeVendor(t.db);
    const real = await adminLogin(t, owner);
    const { secret, header: verified } = await enrol(t, real.header, -30);
    const attacker = await adminLogin(t, owner);
    expect(await claimsOf(t, attacker.header)).toMatchObject({ mfa: 'pending' });

    const mfaRequired = {
      errorCode: 'auth.error.mfa-required',
      params: { reason: 'verification-required' },
    };
    const list = await t.app.inject({
      method: 'GET',
      url: '/v1/me/sessions',
      headers: attacker.header,
    });
    expect(list.statusCode).toBe(403);
    expect(list.json()).toMatchObject(mfaRequired);
    const revokeAll = await t.app.inject({
      method: 'POST',
      url: '/v1/me/sessions/revoke-all',
      headers: { ...attacker.header, 'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0K30' },
    });
    expect(revokeAll.json()).toMatchObject(mfaRequired);
    const presign = (header: Header) =>
      t.app.inject({
        method: 'POST',
        url: '/v1/uploads/presign',
        headers: header,
        payload: { purpose: 'product-image', contentType: 'image/png', size: 1024 },
      });
    expect((await presign(attacker.header)).json()).toMatchObject(mfaRequired);
    // the real, verified session is untouched and still works
    expect((await refresh(t, real.cookie)).statusCode).toBe(200);
    expect((await presign(verified)).statusCode).toBe(200);
    // the attacker can still reach the MFA screen, which is where a code is demanded
    const ok = await verify(t, attacker.header, await codeAt(secret));
    expect(ok.statusCode).toBe(200);
  });

  it('customers cannot enrol; storefront sessions cannot verify', async () => {
    const customer = await makeUser(t.db);
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/enrollment',
      headers: await t.authHeader(customer),
    });
    expect(res.statusCode).toBe(403);
    // a vendor owner signed in on the storefront cannot touch their factor from there
    const { owner } = await makeVendor(t.db);
    const webSession = await t.app.get(TokenService).startSession(owner.id, 'web');
    const webHeader = bearer(
      (await refresh(t, webSession)).json<{ accessToken: string }>().accessToken,
    );
    const fromStorefront = await t.app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/enrollment',
      headers: webHeader,
    });
    expect(fromStorefront.json()).toMatchObject({ errorCode: 'auth.error.refresh-revoked' });

    const admin = await makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_ADMIN'] });
    const { secret } = await enrol(t, (await adminLogin(t, admin)).header, -30);
    const web = await t.app.get(TokenService).startSession(admin.id, 'web');
    const webToken = (await refresh(t, web)).json<{ accessToken: string }>().accessToken;
    const denied = await verify(t, bearer(webToken), await codeAt(secret));
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ errorCode: 'auth.error.refresh-revoked' });
  });

  it('disable needs a valid code and drops the claim from the session', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const session = await adminLogin(t, admin);
    const { secret, header } = await enrol(t, session.header, -30);
    const disable = (code: string, key: string) =>
      t.app.inject({
        method: 'POST',
        url: '/v1/auth/mfa/disable',
        headers: { ...header, 'idempotency-key': key },
        payload: { code },
      });
    expect((await disable('123456', '01J9ZQ4V6N5X8Y7W3T2R1P0K01')).statusCode).toBe(422);
    expect((await disable(await codeAt(secret), '01J9ZQ4V6N5X8Y7W3T2R1P0K02')).statusCode).toBe(
      204,
    );
    await expect(t.db.mfaFactor.count({ where: { userId: admin.id } })).resolves.toBe(0);
    await expect(t.db.mfaRecoveryCode.count({ where: { userId: admin.id } })).resolves.toBe(0);
    const refreshed = await refresh(t, session.cookie);
    expect(
      (await claimsOf(t, bearer(refreshed.json<{ accessToken: string }>().accessToken))).mfa,
    ).toBeUndefined();
  });

  it('another admin resets a lost factor: factor gone, sessions revoked, audited with the reason', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const colleague = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const lost = await adminLogin(t, colleague);
    await enrol(t, lost.header);
    const reset = async (actor: { id: string }, key: string, target = colleague.id) =>
      t.app.inject({
        method: 'POST',
        url: `/v1/platform/users/${target}/mfa/reset`,
        headers: { ...(await t.authHeader(actor)), 'idempotency-key': key },
        payload: { reason: 'lost phone' },
      });

    expect((await reset(staff, '01J9ZQ4V6N5X8Y7W3T2R1P0K10')).statusCode).toBe(403);
    expect((await reset(admin, '01J9ZQ4V6N5X8Y7W3T2R1P0K11', admin.id)).json()).toMatchObject({
      errorCode: 'common.error.forbidden',
      params: { reason: 'self-mfa-reset' },
    });
    const ok = await reset(admin, '01J9ZQ4V6N5X8Y7W3T2R1P0K12');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ revokedSessions: 1 });

    await expect(t.db.mfaFactor.count({ where: { userId: colleague.id } })).resolves.toBe(0);
    const dead = await refresh(t, lost.cookie);
    expect(dead.json()).toMatchObject({ errorCode: 'auth.error.refresh-revoked' });
    const entry = await t.db.auditLog.findFirstOrThrow({ where: { action: 'user.mfa.reset' } });
    expect(entry).toMatchObject({
      actorId: admin.id,
      targetType: 'user',
      targetId: colleague.id,
      metadata: expect.objectContaining({ body: { reason: 'lost phone' } }),
    });
  });
});

describe('Admin 2FA with ADMIN_MFA_REQUIRED=true', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ env: { ADMIN_MFA_REQUIRED: 'true' } });
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  const users = (header: Header) =>
    t.app.inject({ method: 'GET', url: '/v1/platform/users', headers: header });

  it('platform routes refuse an unenrolled admin until enrolment, then the session passes', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const session = await adminLogin(t, admin);
    // the token tells the admin app to show the enrolment screen
    expect(await claimsOf(t, session.header)).toMatchObject({ mfa: 'enroll' });
    const refused = await users(session.header);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      errorCode: 'auth.error.mfa-required',
      params: { reason: 'enrollment-required' },
    });
    const status = await t.app.inject({
      method: 'GET',
      url: '/v1/auth/mfa',
      headers: session.header,
    });
    expect(status.json()).toMatchObject({ enabled: false, verified: false, required: true });

    // nor its own session list (the route admits every role, the admin reaches it as an admin)
    const sessions = (header: Header) =>
      t.app.inject({ method: 'GET', url: '/v1/me/sessions', headers: header });
    expect((await sessions(session.header)).json()).toMatchObject({
      errorCode: 'auth.error.mfa-required',
      params: { reason: 'enrollment-required' },
    });

    const { header } = await enrol(t, session.header);
    expect((await users(header)).statusCode).toBe(200);
    expect((await sessions(header)).statusCode).toBe(200);
    const refreshed = await refresh(t, session.cookie);
    expect(
      (await users(bearer(refreshed.json<{ accessToken: string }>().accessToken))).statusCode,
    ).toBe(200);
  });

  it('every /v1/platform/* route (wave 11 payouts, categories, coupons, bans, analytics, audit …) needs the second factor', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const session = await adminLogin(t, admin);
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const doc = buildOpenApiDocument(t.app);
    const routes = Object.entries(doc.paths)
      .filter(([path]) => path.startsWith('/v1/platform/'))
      .flatMap(([path, item]) =>
        (['get', 'post', 'put', 'patch', 'delete'] as const)
          .filter((method) => item[method] !== undefined)
          .map((method) => ({ method, url: path.replace(/\{[^}]+\}/g, id) })),
      );
    // The wave 11 controllers must be in the sweep, not only the older ones.
    const urls = routes.map((r) => r.url);
    for (const prefix of [
      '/v1/platform/withdrawals',
      '/v1/platform/tax-withholdings',
      '/v1/platform/categories',
      '/v1/platform/coupons',
      `/v1/platform/users/${id}/ban`,
      `/v1/platform/vendors/${id}/commission`,
      '/v1/platform/analytics/queues',
      '/v1/platform/audit-logs',
    ]) {
      expect(urls.some((url) => url.startsWith(prefix))).toBe(true);
    }
    const refused: string[] = [];
    for (const { method, url } of routes) {
      const res = await t.app.inject({
        method: method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
        url,
        headers: { ...session.header, 'idempotency-key': id },
        ...(method === 'get' || method === 'delete' ? {} : { payload: {} }),
      });
      const body = res.json<{ errorCode?: string }>();
      if (res.statusCode !== 403 || body.errorCode !== 'auth.error.mfa-required') {
        refused.push(`${method.toUpperCase()} ${url} → ${res.statusCode} ${body.errorCode ?? ''}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('a new session of an enrolled admin is pending until verified', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const { secret } = await enrol(t, (await adminLogin(t, admin)).header, -30);
    const session = await adminLogin(t, admin);
    expect((await users(session.header)).json()).toMatchObject({
      errorCode: 'auth.error.mfa-required',
      params: { reason: 'verification-required' },
    });
    const ok = await verify(t, session.header, await codeAt(secret));
    expect((await users(bearer(ok.json<{ accessToken: string }>().accessToken))).statusCode).toBe(
      200,
    );
  });

  it('vendor routes are not forced by the platform flag; customers are unaffected', async () => {
    const { owner } = await makeVendor(t.db);
    const session = await adminLogin(t, owner);
    expect((await claimsOf(t, session.header)).mfa).toBeUndefined();
    expect(
      (await t.app.inject({ method: 'GET', url: '/v1/vendor/staff', headers: session.header }))
        .statusCode,
    ).toBe(200);
    const status = await t.app.inject({
      method: 'GET',
      url: '/v1/auth/mfa',
      headers: session.header,
    });
    expect(status.json()).toMatchObject({ required: false });
  });
});
