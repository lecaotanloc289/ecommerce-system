import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DomainError } from '@repo/core';
import { ENV } from '../../src/config/config.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { RefreshTokenStore } from '../../src/auth/refresh-token.store';
import {
  buildClaims,
  hashToken,
  mfaClaim,
  scopeClaimsToApp,
  type RotatedSession,
  TokenService,
} from '../../src/auth/token.service';
import { InMemoryRefreshTokenStore, testEnv } from '../helpers';

const USER_ID = '01J9ZQ4V6N5X8Y7W3T2R1P0M9K';
const VENDOR_ID = '01J9ZQ4V6N5X8Y7W3T2R1P0VND';

/** The new refresh token of a real rotation (not a grace-window retry). */
function rotatedToken(session: RotatedSession): string {
  if (session.refreshToken === null) throw new Error('expected a rotation, got a grace retry');
  return session.refreshToken;
}

async function expectDomainError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(DomainError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('buildClaims', () => {
  it('collects distinct roles and the ACTIVE vendor id', () => {
    expect(
      buildClaims(USER_ID, [
        { role: 'CUSTOMER', vendorId: null, vendor: null },
        { role: 'VENDOR_OWNER', vendorId: VENDOR_ID, vendor: { status: 'ACTIVE' } },
        { role: 'CUSTOMER', vendorId: null, vendor: null },
      ]),
    ).toEqual({ sub: USER_ID, roles: ['CUSTOMER', 'VENDOR_OWNER'], vendorId: VENDOR_ID });
  });

  it('ignores vendor roles of PENDING/SUSPENDED vendors', () => {
    expect(
      buildClaims(USER_ID, [
        { role: 'CUSTOMER', vendorId: null, vendor: null },
        { role: 'VENDOR_OWNER', vendorId: VENDOR_ID, vendor: { status: 'SUSPENDED' } },
        { role: 'VENDOR_STAFF', vendorId: 'other', vendor: { status: 'PENDING' } },
      ]),
    ).toEqual({ sub: USER_ID, roles: ['CUSTOMER'] });
  });

  it('keeps the oldest active vendor when several exist', () => {
    const claims = buildClaims(USER_ID, [
      { role: 'VENDOR_STAFF', vendorId: 'first', vendor: { status: 'ACTIVE' } },
      { role: 'VENDOR_OWNER', vendorId: 'second', vendor: { status: 'ACTIVE' } },
    ]);
    expect(claims.vendorId).toBe('first');
  });
});

describe('scopeClaimsToApp', () => {
  const full = {
    sub: USER_ID,
    roles: ['CUSTOMER', 'PLATFORM_ADMIN', 'VENDOR_OWNER'] as const,
    vendorId: VENDOR_ID,
  };

  it('a storefront session keeps CUSTOMER only and drops the vendor', () => {
    expect(scopeClaimsToApp({ ...full, roles: [...full.roles] }, 'web')).toEqual({
      sub: USER_ID,
      roles: ['CUSTOMER'],
    });
  });

  it('an admin session keeps every role', () => {
    expect(scopeClaimsToApp({ ...full, roles: [...full.roles] }, 'admin')).toEqual({
      ...full,
      roles: [...full.roles],
    });
  });
});

describe('TokenService', () => {
  const env = testEnv();
  let service: TokenService;
  let store: InMemoryRefreshTokenStore;
  let findUnique: jest.Mock;
  const jwt = new JwtService();

  beforeEach(async () => {
    store = new InMemoryRefreshTokenStore();
    findUnique = jest.fn().mockResolvedValue({
      id: USER_ID,
      roles: [{ role: 'CUSTOMER', vendorId: null, vendor: null }],
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        TokenService,
        { provide: JwtService, useValue: jwt },
        { provide: RefreshTokenStore, useValue: store },
        { provide: PrismaService, useValue: { client: { user: { findUnique } } } },
        { provide: ENV, useValue: env },
      ],
    }).compile();
    service = moduleRef.get(TokenService);
  });

  describe('access tokens', () => {
    it('issues a 15m Bearer token whose claims come from UserRole rows', async () => {
      const issued = await service.issueAccessToken(USER_ID, 'admin');
      expect(issued).toMatchObject({ tokenType: 'Bearer', expiresIn: 15 * 60 });
      const claims = await service.verifyAccessToken(issued?.accessToken ?? '');
      expect(claims).toEqual({ sub: USER_ID, roles: ['CUSTOMER'] });
    });

    it('returns null for a user that no longer exists', async () => {
      findUnique.mockResolvedValueOnce(null);
      await expect(service.issueAccessToken(USER_ID, 'admin')).resolves.toBeNull();
    });

    it('rejects a token signed with another secret', async () => {
      const forged = await jwt.signAsync(
        { sub: USER_ID, roles: ['PLATFORM_ADMIN'] },
        { secret: 'some-other-secret-0123456789abcdefgh' },
      );
      await expectDomainError(service.verifyAccessToken(forged), 'auth.error.token-invalid');
    });

    it('rejects a refresh token used as an access token', async () => {
      const refresh = await service.startSession(USER_ID, 'web');
      await expectDomainError(service.verifyAccessToken(refresh), 'auth.error.token-invalid');
    });

    it('reports expiry distinctly', async () => {
      const expired = await jwt.signAsync(
        { sub: USER_ID, roles: ['CUSTOMER'], exp: Math.floor(Date.now() / 1000) - 10 },
        { secret: env.JWT_ACCESS_SECRET },
      );
      await expectDomainError(service.verifyAccessToken(expired), 'auth.error.token-expired');
    });
  });

  describe('refresh rotation', () => {
    it('starts a family storing only the token hash', async () => {
      const token = await service.startSession(USER_ID, 'web');
      const [family] = [...store.families.values()];
      expect(store.families.size).toBe(1);
      expect(family).toEqual({
        userId: USER_ID,
        current: hashToken(token),
        ttl: 30 * 86_400,
        app: 'web',
      });
      expect(JSON.stringify(family)).not.toContain(token);
    });

    it('rotates: returns a new refresh token + access token, and the old one stops working', async () => {
      const first = await service.startSession(USER_ID, 'web');
      const rotated = await service.rotate(first);

      const second = rotatedToken(rotated);
      expect(second).not.toBe(first);
      expect(rotated.access.tokenType).toBe('Bearer');
      const [family] = [...store.families.values()];
      expect(family?.current).toBe(hashToken(second));

      const again = await service.rotate(second);
      expect(rotatedToken(again)).not.toBe(second);
    });

    it('a concurrent retry of the just-rotated token (grace window) gets an access token only', async () => {
      const first = await service.startSession(USER_ID, 'web');
      const winner = rotatedToken(await service.rotate(first));

      const retry = await service.rotate(first);
      expect(retry.refreshToken).toBeNull();
      expect(retry.access.tokenType).toBe('Bearer');
      // Family intact; the winner's token is still the current one.
      expect(store.families.size).toBe(1);
      await expect(service.rotate(winner)).resolves.toHaveProperty('refreshToken');
    });

    it('a DB failure before the swap leaves the presented token usable (no false reuse)', async () => {
      const first = await service.startSession(USER_ID, 'web');
      findUnique.mockRejectedValueOnce(new Error('db blip'));
      await expect(service.rotate(first)).rejects.toThrow('db blip');

      // Client retries with the same cookie → a normal rotation, not reuse.
      const retried = await service.rotate(first);
      expect(rotatedToken(retried)).not.toBe(first);
      expect(store.families.size).toBe(1);
    });

    it('detects reuse of a rotated token and revokes the whole family', async () => {
      const first = await service.startSession(USER_ID, 'web');
      const second = rotatedToken(await service.rotate(first));
      store.skipGraceWindow();

      // Attacker replays the stolen, already-rotated token after the grace window.
      await expectDomainError(service.rotate(first), 'auth.error.refresh-revoked');
      expect(store.families.size).toBe(0);

      // The legitimate (latest) token is dead too.
      await expectDomainError(service.rotate(second), 'auth.error.refresh-revoked');
    });

    it('a token two rotations old is reuse even inside the grace window', async () => {
      const first = await service.startSession(USER_ID, 'web');
      const second = rotatedToken(await service.rotate(first));
      await service.rotate(second);

      await expectDomainError(service.rotate(first), 'auth.error.refresh-revoked');
      expect(store.families.size).toBe(0);
    });

    describe('app scope', () => {
      const elevated = {
        id: USER_ID,
        roles: [
          { role: 'CUSTOMER', vendorId: null, vendor: null },
          { role: 'PLATFORM_ADMIN', vendorId: null, vendor: null },
          { role: 'VENDOR_OWNER', vendorId: VENDOR_ID, vendor: { status: 'ACTIVE' } },
        ],
      };
      const accessClaims = async (session: RotatedSession) =>
        service.verifyAccessToken(session.access.accessToken);
      /** Any session id (a ULID): the `sid` claim names the family that minted the token. */
      const SID = expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/);

      it('a web session mints CUSTOMER-only access tokens, on every rotation', async () => {
        findUnique.mockResolvedValue(elevated);
        const first = await service.startSession(USER_ID, 'web');
        const once = await service.rotate(first);
        expect(await accessClaims(once)).toEqual({ sub: USER_ID, roles: ['CUSTOMER'], sid: SID });
        const twice = await service.rotate(rotatedToken(once));
        expect(await accessClaims(twice)).toEqual({ sub: USER_ID, roles: ['CUSTOMER'], sid: SID });
      });

      it('an admin session mints every role', async () => {
        findUnique.mockResolvedValue(elevated);
        const rotated = await service.rotate(await service.startSession(USER_ID, 'admin'));
        expect(await accessClaims(rotated)).toEqual({
          sub: USER_ID,
          roles: ['CUSTOMER', 'PLATFORM_ADMIN', 'VENDOR_OWNER'],
          vendorId: VENDOR_ID,
          sid: SID,
        });
        // the app stays in the family's next refresh token
        const again = await service.rotate(rotatedToken(rotated));
        expect((await accessClaims(again)).roles).toContain('PLATFORM_ADMIN');
      });

      /** A refresh token signed before the `app` claim existed, with its live family. */
      const legacySession = async () => {
        const legacy = await jwt.signAsync(
          { sub: USER_ID, fid: '01J9ZQ4V6N5X8Y7W3T2R1P0FAM', jti: '01J9ZQ4V6N5X8Y7W3T2R1P0JTA' },
          { secret: env.JWT_REFRESH_SECRET, expiresIn: 60 },
        );
        store.families.set('01J9ZQ4V6N5X8Y7W3T2R1P0FAM', {
          userId: USER_ID,
          current: hashToken(legacy),
          ttl: 60,
        });
        return legacy;
      };

      it("a customer's refresh token from before the app claim is scoped as web", async () => {
        const rotated = await service.rotate(await legacySession());
        const sid = '01J9ZQ4V6N5X8Y7W3T2R1P0FAM';
        expect(await accessClaims(rotated)).toEqual({ sub: USER_ID, roles: ['CUSTOMER'], sid });
        // and the next token of the family carries the scope
        findUnique.mockResolvedValue(elevated);
        const again = await service.rotate(rotatedToken(rotated));
        expect(await accessClaims(again)).toEqual({ sub: USER_ID, roles: ['CUSTOMER'], sid });
      });

      it("a privileged user's refresh token from before the app claim signs them out", async () => {
        findUnique.mockResolvedValue(elevated);
        await expectDomainError(
          service.rotate(await legacySession()),
          'auth.error.refresh-revoked',
        );
        expect(store.families.size).toBe(0);
      });
    });

    it('rejects tampered and expired refresh tokens without touching the store', async () => {
      await service.startSession(USER_ID, 'web');
      await expectDomainError(service.rotate('not-a-jwt'), 'auth.error.token-invalid');
      const expired = await jwt.signAsync(
        { sub: USER_ID, fid: 'f', jti: 'j', exp: Math.floor(Date.now() / 1000) - 10 },
        { secret: env.JWT_REFRESH_SECRET },
      );
      await expectDomainError(service.rotate(expired), 'auth.error.token-expired');
      expect(store.families.size).toBe(1);
    });

    it('revokes the family when the user no longer exists', async () => {
      const token = await service.startSession(USER_ID, 'web');
      findUnique.mockResolvedValueOnce(null);
      await expectDomainError(service.rotate(token), 'auth.error.refresh-revoked');
      expect(store.families.size).toBe(0);
    });
  });

  describe('second factor (G9) and sessions', () => {
    const withFactor = (factorId: string | null) => ({
      id: USER_ID,
      roles: [
        { role: 'CUSTOMER', vendorId: null, vendor: null },
        { role: 'PLATFORM_ADMIN', vendorId: null, vendor: null },
      ],
      mfaFactor: factorId ? { id: factorId, enabledAt: new Date() } : null,
    });
    const claimsOf = (token: string) => service.verifyAccessToken(token);

    it('mfaClaim: none without a factor, pending until the session verifies', () => {
      expect(mfaClaim(false, true)).toBeUndefined();
      expect(mfaClaim(false, false, true)).toBe('enroll');
      expect(mfaClaim(true, true, true)).toBe('verified');
      expect(mfaClaim(true, false)).toBe('pending');
      expect(mfaClaim(true, true)).toBe('verified');
    });

    it('an enrolled user’s admin session is pending until it passes the factor, then stays verified', async () => {
      findUnique.mockResolvedValue(withFactor('F1'));
      const first = await service.startSession(USER_ID, 'admin');
      const rotated = await service.rotate(first);
      expect((await claimsOf(rotated.access.accessToken)).mfa).toBe('pending');

      const sid = (await claimsOf(rotated.access.accessToken)).sid ?? '';
      await service.markSessionMfa(USER_ID, sid, 'F1');
      const verified = await service.verifiedSessionToken(USER_ID, sid, 'F1');
      expect(await claimsOf(verified.accessToken)).toMatchObject({ mfa: 'verified', sid });
      // later refreshes of the same family keep the claim
      const again = await service.rotate(rotatedToken(rotated));
      expect((await claimsOf(again.access.accessToken)).mfa).toBe('verified');
    });

    it('a passed factor counts only while it is the user’s factor (disabled, reset or re-enrolled)', async () => {
      findUnique.mockResolvedValue(withFactor('F1'));
      const rotated = await service.rotate(await service.startSession(USER_ID, 'admin'));
      await service.markSessionMfa(
        USER_ID,
        (await claimsOf(rotated.access.accessToken)).sid ?? '',
        'F1',
      );

      findUnique.mockResolvedValue(withFactor(null));
      const disabled = await service.rotate(rotatedToken(rotated));
      expect((await claimsOf(disabled.access.accessToken)).mfa).toBeUndefined();

      // re-enrolled from another device: a new factor id — this session must pass it again
      findUnique.mockResolvedValue(withFactor('F2'));
      const reEnrolled = await service.rotate(rotatedToken(disabled));
      expect((await claimsOf(reEnrolled.access.accessToken)).mfa).toBe('pending');
    });

    it('storefront tokens never carry the mfa claim, and web sessions cannot be marked', async () => {
      findUnique.mockResolvedValue(withFactor('F1'));
      const rotated = await service.rotate(await service.startSession(USER_ID, 'web'));
      const claims = await claimsOf(rotated.access.accessToken);
      expect(claims.mfa).toBeUndefined();
      await expectDomainError(
        service.markSessionMfa(USER_ID, claims.sid ?? '', 'F1'),
        'auth.error.refresh-revoked',
      );
    });

    it('marking refuses another user’s or a revoked session; forgetting undoes it', async () => {
      findUnique.mockResolvedValue(withFactor('F1'));
      const token = await service.startSession(USER_ID, 'admin');
      const [sid = ''] = [...store.families.keys()];
      await expectDomainError(
        service.markSessionMfa('01J9ZQ4V6N5X8Y7W3T2R1P0OTH', sid, 'F1'),
        'auth.error.refresh-revoked',
      );
      await service.markSessionMfa(USER_ID, sid, 'F1');
      await service.forgetSessionMfa(sid, 'F1');
      expect(store.families.get(sid)?.mfa).toBeUndefined();
      await service.revoke(token);
      await expectDomainError(
        service.markSessionMfa(USER_ID, sid, 'F1'),
        'auth.error.refresh-revoked',
      );
    });

    it('revokeSession is scoped to the owner; revokeAllForUser can keep the current one', async () => {
      await service.startSession(USER_ID, 'admin');
      await service.startSession(USER_ID, 'web');
      const keep = await service.startSession(USER_ID, 'admin');
      const ids = [...store.families.keys()];
      const keepId = ids[2] ?? '';
      await expectDomainError(
        service.revokeSession('01J9ZQ4V6N5X8Y7W3T2R1P0OTH', ids[0] ?? ''),
        'auth.error.session-not-found',
      );
      await expect(service.revokeAllForUser(USER_ID, keepId)).resolves.toBe(2);
      await expect(service.rotate(keep)).resolves.toHaveProperty('refreshToken');
      await service.revokeSession(USER_ID, keepId);
      await expectDomainError(service.rotate(keep), 'auth.error.refresh-revoked');
    });
  });

  describe('logout revoke', () => {
    it('revokes the family so the token can no longer be refreshed', async () => {
      const token = await service.startSession(USER_ID, 'web');
      await service.revoke(token);
      expect(store.families.size).toBe(0);
      await expectDomainError(service.rotate(token), 'auth.error.refresh-revoked');
    });

    it('only revokes the presented session, not other logins', async () => {
      const laptop = await service.startSession(USER_ID, 'web');
      const phone = await service.startSession(USER_ID, 'web');
      await service.revoke(laptop);
      await expect(service.rotate(phone)).resolves.toHaveProperty('refreshToken');
    });

    it('ignores an invalid token (idempotent logout)', async () => {
      await service.startSession(USER_ID, 'web');
      await expect(service.revoke('garbage')).resolves.toBeUndefined();
      expect(store.families.size).toBe(1);
    });
  });

  describe('account status (G7)', () => {
    it.each([
      ['BANNED', 'auth.error.account-banned'],
      ['DELETED', 'auth.error.refresh-revoked'],
    ])('refresh of a %s user is refused and the family revoked', async (status, code) => {
      const refresh = await service.startSession(USER_ID, 'web');
      findUnique.mockResolvedValue({
        id: USER_ID,
        status,
        roles: [{ role: 'CUSTOMER', vendorId: null, vendor: null }],
      });
      await expectDomainError(service.rotate(refresh), code);
      expect(store.families.size).toBe(0);
    });

    it('issues no access token to a banned user', async () => {
      findUnique.mockResolvedValue({
        id: USER_ID,
        status: 'BANNED',
        roles: [{ role: 'CUSTOMER', vendorId: null, vendor: null }],
      });
      await expect(service.issueAccessToken(USER_ID, 'admin')).resolves.toBeNull();
    });
  });
});
