import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DomainError, type Role } from '@repo/core';
import { TokenService } from '../../src/auth/token.service';
import { JwtAuthGuard } from '../../src/auth/guards/jwt-auth.guard';
import { type BlockedAccountState, UserAccessStore } from '../../src/auth/user-access.store';
import { assertMfaPolicy, RolesGuard } from '../../src/auth/guards/roles.guard';
import { PlatformRoleGuard } from '../../src/auth/guards/platform-role.guard';
import { PrismaService } from '../../src/prisma/prisma.service';
import { OAuthCallbackGuard, OAuthStartGuard } from '../../src/auth/guards/oauth.guards';
import { MfaExempt } from '../../src/auth/decorators/mfa-exempt.decorator';
import { ALL_ROLES, Roles } from '../../src/auth/decorators/roles.decorator';
import {
  currentUserFactory,
  oauthProfileFactory,
} from '../../src/auth/decorators/current-user.decorator';
import { AccessTokenClaimsSchema, type AccessTokenClaimsInput } from '../../src/auth/auth.schemas';
import { fakeReply, fakeRequest, httpContext, testEnv } from '../helpers';

const USER_ID = '01J9ZQ4V6N5X8Y7W3T2R1P0M9K';
const VENDOR_ID = '01J9ZQ4V6N5X8Y7W3T2R1P0VND';

function verifierReturning(
  result: AccessTokenClaimsInput | Error,
): Pick<TokenService, 'verifyAccessToken'> {
  return {
    verifyAccessToken: jest.fn(() =>
      result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(AccessTokenClaimsSchema.parse(result)),
    ),
  };
}

describe('JwtAuthGuard', () => {
  const makeGuard = async (
    verifier: Pick<TokenService, 'verifyAccessToken'>,
    blocked: BlockedAccountState | null = null,
  ) => {
    const access: Pick<UserAccessStore, 'blockedState'> = {
      blockedState: jest.fn(() => Promise.resolve(blocked)),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        JwtAuthGuard,
        { provide: TokenService, useValue: verifier },
        { provide: UserAccessStore, useValue: access },
      ],
    }).compile();
    return moduleRef.get(JwtAuthGuard);
  };

  it('rejects a request without a Bearer token', async () => {
    const guard = await makeGuard(verifierReturning({ sub: USER_ID, roles: [] }));
    await expect(guard.canActivate(httpContext(fakeRequest()))).rejects.toMatchObject({
      code: 'common.error.unauthorized',
    });
    await expect(
      guard.canActivate(httpContext(fakeRequest({ headers: { authorization: 'Basic abc' } }))),
    ).rejects.toMatchObject({ code: 'common.error.unauthorized' });
  });

  it('propagates token verification errors', async () => {
    const guard = await makeGuard(verifierReturning(new DomainError('auth.error.token-expired')));
    const request = fakeRequest({ headers: { authorization: 'Bearer abc' } });
    await expect(guard.canActivate(httpContext(request))).rejects.toMatchObject({
      code: 'auth.error.token-expired',
    });
    expect(request.user).toBeUndefined();
  });

  it('sets request.user from verified claims', async () => {
    const verifier = verifierReturning({
      sub: USER_ID,
      roles: ['VENDOR_OWNER'],
      vendorId: VENDOR_ID,
    });
    const request = fakeRequest({ headers: { authorization: 'Bearer good.token' } });

    const guard = await makeGuard(verifier);
    await expect(guard.canActivate(httpContext(request))).resolves.toBe(true);
    expect(verifier.verifyAccessToken).toHaveBeenCalledWith('good.token');
    expect(request.user).toEqual({ id: USER_ID, roles: ['VENDOR_OWNER'], vendorId: VENDOR_ID });
  });

  it.each([
    ['BANNED', 'auth.error.account-banned'],
    ['DELETED', 'common.error.unauthorized'],
  ] as const)('refuses a valid token of a %s user (Redis flag)', async (state, code) => {
    const guard = await makeGuard(verifierReturning({ sub: USER_ID, roles: ['CUSTOMER'] }), state);
    const request = fakeRequest({ headers: { authorization: 'Bearer good.token' } });
    await expect(guard.canActivate(httpContext(request))).rejects.toMatchObject({ code });
    expect(request.user).toBeUndefined();
  });
});

describe('RolesGuard + @Roles', () => {
  @Roles('PLATFORM_ADMIN')
  class AdminController {
    anyAdmin() {}
    @Roles('VENDOR_OWNER', 'VENDOR_STAFF')
    vendorOnly() {}
  }
  class UndeclaredController {
    forgotRoles() {}
  }
  class OpenController {
    @Roles(...ALL_ROLES)
    open() {}
  }

  const guard = new RolesGuard(new Reflector(), testEnv());
  const ctx = (user: unknown, cls: new () => object, handler: () => void) =>
    httpContext(fakeRequest({ user }), fakeReply(), { cls, handler });

  it('fails closed: forbids a guarded route that declares no @Roles', () => {
    expect(() =>
      guard.canActivate(
        ctx(
          { id: 'u', roles: ['PLATFORM_ADMIN'] },
          UndeclaredController,
          UndeclaredController.prototype.forgotRoles,
        ),
      ),
    ).toThrow(expect.objectContaining({ code: 'common.error.forbidden' }));
  });

  it('@Roles(...ALL_ROLES) admits any authenticated user', () => {
    expect(
      guard.canActivate(
        ctx({ id: 'u', roles: ['CUSTOMER'] }, OpenController, OpenController.prototype.open),
      ),
    ).toBe(true);
  });

  it('allows a user holding one of the required roles (handler overrides class)', () => {
    const user = { id: 'u', roles: ['CUSTOMER', 'VENDOR_STAFF'] };
    expect(
      guard.canActivate(ctx(user, AdminController, AdminController.prototype.vendorOnly)),
    ).toBe(true);
  });

  it('falls back to class-level @Roles', () => {
    expect(
      guard.canActivate(
        ctx(
          { id: 'u', roles: ['PLATFORM_ADMIN'] },
          AdminController,
          AdminController.prototype.anyAdmin,
        ),
      ),
    ).toBe(true);
  });

  it('forbids a user without the required role', () => {
    expect(() =>
      guard.canActivate(
        ctx({ id: 'u', roles: ['CUSTOMER'] }, AdminController, AdminController.prototype.anyAdmin),
      ),
    ).toThrow(expect.objectContaining({ code: 'common.error.forbidden' }));
  });

  it('rejects when JwtAuthGuard did not run', () => {
    expect(() =>
      guard.canActivate(ctx(undefined, AdminController, AdminController.prototype.anyAdmin)),
    ).toThrow(expect.objectContaining({ code: 'common.error.unauthorized' }));
  });
});

describe('RolesGuard second-factor policy (G9)', () => {
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  class ConsoleController {
    read() {}
    @Roles(...ALL_ROLES)
    open() {}
    @Roles(...ALL_ROLES)
    @MfaExempt()
    exempt() {}
  }
  @Roles('VENDOR_OWNER', 'VENDOR_STAFF')
  class ShopController {
    write() {}
    @Roles('CUSTOMER', 'VENDOR_OWNER', 'VENDOR_STAFF')
    upload() {}
  }

  const strict = new RolesGuard(new Reflector(), testEnv({ ADMIN_MFA_REQUIRED: 'true' }));
  const relaxed = new RolesGuard(new Reflector(), testEnv());
  const ctx = (user: unknown, cls: new () => object, handler: () => void) =>
    httpContext(fakeRequest({ user }), fakeReply(), { cls, handler });
  const admin = (mfa?: 'pending' | 'verified') => ({
    id: 'u',
    roles: ['CUSTOMER', 'PLATFORM_ADMIN', 'VENDOR_OWNER'] satisfies Role[],
    ...(mfa && { mfa }),
  });

  it('ADMIN_MFA_REQUIRED: a platform route needs a verified session', () => {
    expect(() =>
      strict.canActivate(ctx(admin(), ConsoleController, ConsoleController.prototype.read)),
    ).toThrow(
      expect.objectContaining({
        code: 'auth.error.mfa-required',
        params: { reason: 'enrollment-required' },
      }),
    );
    expect(
      strict.canActivate(
        ctx(admin('verified'), ConsoleController, ConsoleController.prototype.read),
      ),
    ).toBe(true);
  });

  it('without ADMIN_MFA_REQUIRED a platform user without a factor passes', () => {
    expect(
      relaxed.canActivate(ctx(admin(), ConsoleController, ConsoleController.prototype.read)),
    ).toBe(true);
  });

  it('an enabled factor (opt-in, e.g. a shop owner) is enforced on every privileged route', () => {
    for (const guard of [strict, relaxed]) {
      expect(() =>
        guard.canActivate(ctx(admin('pending'), ShopController, ShopController.prototype.write)),
      ).toThrow(
        expect.objectContaining({
          code: 'auth.error.mfa-required',
          params: { reason: 'verification-required' },
        }),
      );
    }
  });

  it('@MfaExempt() routes stay reachable (the MFA screens), even for a pending session', () => {
    expect(
      strict.canActivate(
        ctx(admin('pending'), ConsoleController, ConsoleController.prototype.exempt),
      ),
    ).toBe(true);
  });

  it('a route open to every role is gated for a user who reaches it through a portal role', () => {
    // e.g. `/me/sessions`: a first-factor-only session must not list / revoke the real sessions
    expect(() =>
      relaxed.canActivate(
        ctx(admin('pending'), ConsoleController, ConsoleController.prototype.open),
      ),
    ).toThrow(expect.objectContaining({ params: { reason: 'verification-required' } }));
    expect(() =>
      strict.canActivate(ctx(admin(), ConsoleController, ConsoleController.prototype.open)),
    ).toThrow(expect.objectContaining({ params: { reason: 'enrollment-required' } }));
    // a customer-only token (storefront session) is never gated there
    expect(
      strict.canActivate(
        ctx({ id: 'u', roles: ['CUSTOMER'] }, ConsoleController, ConsoleController.prototype.open),
      ),
    ).toBe(true);
  });

  it('a route mixing CUSTOMER and vendor roles is gated for a vendor user (`/uploads/presign`)', () => {
    const staff = { id: 'u', roles: ['CUSTOMER', 'VENDOR_STAFF'], mfa: 'pending' as const };
    expect(() =>
      relaxed.canActivate(ctx(staff, ShopController, ShopController.prototype.upload)),
    ).toThrow(expect.objectContaining({ code: 'auth.error.mfa-required' }));
    expect(
      relaxed.canActivate(
        ctx({ id: 'c', roles: ['CUSTOMER'] }, ShopController, ShopController.prototype.upload),
      ),
    ).toBe(true);
  });

  it('a CUSTOMER-only route is not gated (it grants nothing a portal role adds)', () => {
    expect(() => assertMfaPolicy(['CUSTOMER'], admin('pending'), true)).not.toThrow();
  });

  it('a vendor route is not gated by ADMIN_MFA_REQUIRED (platform roles only)', () => {
    expect(() =>
      assertMfaPolicy(['VENDOR_OWNER'], { roles: ['VENDOR_OWNER', 'PLATFORM_ADMIN'] }, true),
    ).not.toThrow();
    expect(() => assertMfaPolicy(['PLATFORM_ADMIN'], { roles: ['PLATFORM_ADMIN'] }, true)).toThrow(
      expect.objectContaining({ code: 'auth.error.mfa-required' }),
    );
  });
});

describe('PlatformRoleGuard', () => {
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  class ConsoleController {
    read() {}
    @Roles('PLATFORM_ADMIN')
    adminOnly() {}
    @Roles('VENDOR_OWNER')
    misplaced() {}
  }

  const makeGuard = async (held: number) => {
    const count = jest.fn(() => Promise.resolve(held));
    const moduleRef = await Test.createTestingModule({
      providers: [
        PlatformRoleGuard,
        Reflector,
        { provide: PrismaService, useValue: { client: { userRole: { count } } } },
      ],
    }).compile();
    return { guard: moduleRef.get(PlatformRoleGuard), count };
  };
  const ctx = (user: unknown, handler: () => void) =>
    httpContext(fakeRequest({ user }), fakeReply(), { cls: ConsoleController, handler });

  it('re-checks only the platform roles the route allows and the token claims', async () => {
    const { guard, count } = await makeGuard(1);
    const user = { id: 'u', roles: ['CUSTOMER', 'PLATFORM_STAFF'] };
    await expect(guard.canActivate(ctx(user, ConsoleController.prototype.read))).resolves.toBe(
      true,
    );
    expect(count).toHaveBeenCalledWith({
      where: { userId: 'u', vendorId: null, role: { in: ['PLATFORM_STAFF'] } },
    });
  });

  it('forbids a stale token whose platform role row is gone', async () => {
    const { guard } = await makeGuard(0);
    await expect(
      guard.canActivate(
        ctx({ id: 'u', roles: ['PLATFORM_ADMIN'] }, ConsoleController.prototype.adminOnly),
      ),
    ).rejects.toMatchObject({ code: 'common.error.forbidden' });
  });

  it('fails closed on a route that allows no platform role', async () => {
    const { guard, count } = await makeGuard(1);
    await expect(
      guard.canActivate(
        ctx({ id: 'u', roles: ['VENDOR_OWNER'] }, ConsoleController.prototype.misplaced),
      ),
    ).rejects.toMatchObject({ code: 'common.error.forbidden' });
    await expect(
      guard.canActivate(ctx(undefined, ConsoleController.prototype.read)),
    ).rejects.toMatchObject({ code: 'common.error.unauthorized' });
    expect(count).not.toHaveBeenCalled();
  });
});

describe('@CurrentUser / @CurrentOAuthProfile factories', () => {
  it('returns request.user', () => {
    const user = { id: 'u', roles: ['CUSTOMER'] };
    expect(currentUserFactory(undefined, httpContext(fakeRequest({ user })))).toBe(user);
  });

  it('throws unauthorized when there is no user', () => {
    expect(() => currentUserFactory(undefined, httpContext(fakeRequest()))).toThrow(
      expect.objectContaining({ code: 'common.error.unauthorized' }),
    );
  });

  it('returns request.oauthProfile or throws oauth-failed', () => {
    const oauthProfile = { provider: 'GOOGLE' };
    expect(oauthProfileFactory(undefined, httpContext(fakeRequest({ oauthProfile })))).toBe(
      oauthProfile,
    );
    expect(() => oauthProfileFactory(undefined, httpContext(fakeRequest()))).toThrow(
      expect.objectContaining({ code: 'auth.error.oauth-failed' }),
    );
  });
});

describe('OAuth state (login-CSRF) guards', () => {
  const env = testEnv({
    OAUTH_CALLBACK_ORIGIN_WEB: 'https://shop.example.com',
    OAUTH_CALLBACK_ORIGIN_ADMIN: 'https://admin.example.com',
  });
  const cookieOptions = expect.objectContaining({
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/v1/auth',
  });

  it("start guard binds the state to the app's cookie and sends that app's callback URL", () => {
    const guard = new (OAuthStartGuard('google'))(env);
    const reply = fakeReply();
    const options = guard.getAuthenticateOptions(
      httpContext(fakeRequest({ query: { app: 'admin' } }), reply),
    );

    expect(options).toEqual({
      session: false,
      state: expect.stringMatching(/^admin\.[\w-]{43}$/),
      callbackURL: 'https://admin.example.com/v1/auth/google/callback',
    });
    expect(reply.setCookie).toHaveBeenCalledWith(
      'oauth_state_admin',
      options?.state,
      cookieOptions,
    );
  });

  it('start guard falls back to app=web for an unknown app', () => {
    const guard = new (OAuthStartGuard('facebook'))(env);
    const reply = fakeReply();
    const options = guard.getAuthenticateOptions(
      httpContext(fakeRequest({ query: { app: 'evil' } }), reply),
    );
    expect(options).toMatchObject({
      state: expect.stringMatching(/^web\./),
      callbackURL: 'https://shop.example.com/v1/auth/facebook/callback',
    });
    expect(reply.setCookie).toHaveBeenCalledWith('oauth_state_web', options?.state, cookieOptions);
  });

  it.each([
    ['no state cookie', {}, { state: 'web.abc' }],
    ['no state param', { oauth_state_web: 'web.abc' }, {}],
    ['mismatched state', { oauth_state_web: 'web.abc' }, { state: 'web.abd' }],
    ['a state that names no app', { oauth_state_web: 'abc' }, { state: 'abc' }],
    [
      "a state held by the other app's cookie",
      { oauth_state_web: 'admin.abc' },
      { state: 'admin.abc' },
    ],
  ])('callback guard rejects %s before contacting the provider', (_case, cookies, query) => {
    const guard = new (OAuthCallbackGuard('google'))(env);
    const request = fakeRequest({ cookies, query });
    expect(() => guard.canActivate(httpContext(request, fakeReply()))).toThrow(
      expect.objectContaining({ code: 'auth.error.oauth-failed' }),
    );
    expect(request).not.toHaveProperty('oauthApp');
  });

  it('callback guard clears the state cookie of the app the state names (single use)', () => {
    const guard = new (OAuthCallbackGuard('google'))(env);
    const reply = fakeReply();
    const request = fakeRequest({
      cookies: { oauth_state_admin: 'admin.abc' },
      query: { state: 'admin.abd' },
    });
    expect(() => guard.canActivate(httpContext(request, reply))).toThrow();
    expect(reply.clearCookie).toHaveBeenCalledWith('oauth_state_admin', cookieOptions);
  });

  it("callback guard exchanges the code with the verified app's callback URL", () => {
    const guard = new (OAuthCallbackGuard('facebook'))(env);
    expect(
      guard.getAuthenticateOptions(httpContext({ ...fakeRequest(), oauthApp: 'admin' })),
    ).toEqual({
      session: false,
      property: 'oauthProfile',
      callbackURL: 'https://admin.example.com/v1/auth/facebook/callback',
    });
    expect(() => guard.getAuthenticateOptions(httpContext(fakeRequest()))).toThrow(
      expect.objectContaining({ code: 'auth.error.oauth-failed' }),
    );
  });
});
