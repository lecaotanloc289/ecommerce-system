import { deriveAuditAction, deriveAuditTarget, isAuditedRoute } from '../../src/audit/audit-action';
import { isSensitiveKey, redactForAudit } from '../../src/audit/audit-redaction';
import { formatRecoveryCode, generateRecoveryCodes, MfaCrypto } from '../../src/mfa/mfa-crypto';
import { newTotpSecret, totpCode, totpUri, verifyTotp } from '../../src/mfa/totp';

describe('audit action / target derivation', () => {
  it('audits mutations under /v1/platform and /v1/vendor only', () => {
    expect(isAuditedRoute('POST', '/v1/platform/vendors/:id/suspend')).toBe(true);
    expect(isAuditedRoute('delete', '/v1/vendor/staff/:userId')).toBe(true);
    expect(isAuditedRoute('GET', '/v1/platform/vendors')).toBe(false);
    expect(isAuditedRoute('POST', '/v1/vendor-invitations/accept')).toBe(false);
    expect(isAuditedRoute('POST', '/v1/orders/checkout')).toBe(false);
  });

  it('derives a stable action name from method + route', () => {
    expect(deriveAuditAction('PATCH', '/v1/platform/settings')).toBe('platform.settings:patch');
    expect(deriveAuditAction('POST', '/v1/platform/vendors/:id/suspend')).toBe(
      'platform.vendors.suspend:post',
    );
    expect(deriveAuditAction('DELETE', '/v1/platform/users/:id/roles/:role')).toBe(
      'platform.users.roles:delete',
    );
  });

  it('targets the first route param, an explicit param, or the created record', () => {
    expect(
      deriveAuditTarget('/v1/platform/users/:id/roles/:role', { id: 'U1', role: 'X' }, null),
    ).toEqual({ targetType: 'users', targetId: 'U1' });
    expect(
      deriveAuditTarget('/v1/platform/users/:id/mfa/reset', { id: 'U1' }, null, {
        targetType: 'user',
        targetParam: 'id',
      }),
    ).toEqual({ targetType: 'user', targetId: 'U1' });
    expect(deriveAuditTarget('/v1/vendor/products', {}, { id: 'P1', name: 'x' })).toEqual({
      targetType: 'products',
      targetId: 'P1',
    });
    expect(deriveAuditTarget('/v1/platform/settings', {}, { commissionBps: 1 })).toEqual({
      targetType: 'settings',
      targetId: null,
    });
  });
});

describe('audit redaction', () => {
  it.each([
    'token',
    'accessToken',
    'refresh_token',
    'clientSecret',
    'password',
    'otp',
    'totpCode',
    'recoveryCode',
    'accountNumber',
    'bank_account',
    'cardNumber',
    'apiKey',
    'Authorization',
    'iban',
  ])('%s is sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['reason', 'name', 'footprint', 'accountNote', 'couponCode', 'pinned', 'displayName'])(
    '%s is kept',
    (key) => {
      expect(isSensitiveKey(key)).toBe(false);
    },
  );

  it('redacts nested values, numeric codes only, truncates, never mutates the input', () => {
    const input = {
      a: { b: [{ secret: 's' }, { code: '123456' }, { code: 'SUMMER' }] },
      long: 'y'.repeat(501),
      many: Array.from({ length: 52 }, (_, i) => i),
      when: new Date('2026-11-30T00:00:00Z'),
      big: 12n,
    };
    const copy = structuredClone(input);
    expect(redactForAudit(input)).toEqual({
      a: { b: [{ secret: '[redacted]' }, { code: '[redacted]' }, { code: 'SUMMER' }] },
      long: `${'y'.repeat(500)}…`,
      many: [...Array.from({ length: 50 }, (_, i) => i), '[+2 more]'],
      when: '2026-11-30T00:00:00.000Z',
      big: '12',
    });
    expect(input).toEqual(copy);
  });

  it('redacts one-time codes given as numbers or under code-like keys, keeps other numbers', () => {
    expect(
      redactForAudit({
        code: 123456,
        pin: 1234,
        verification: '654321',
        smsCode: ' 112233 ',
        challenge: 99887766,
        couponCode: 'SALE10',
        quantity: 123456,
        stockOnHand: 4000,
      }),
    ).toEqual({
      code: '[redacted]',
      pin: '[redacted]',
      verification: '[redacted]',
      smsCode: '[redacted]',
      challenge: '[redacted]',
      couponCode: 'SALE10',
      quantity: 123456,
      stockOnHand: 4000,
    });
  });

  it('cuts deep nesting', () => {
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: 'x' } } } } } } };
    expect(JSON.stringify(redactForAudit(deep))).toContain('[truncated]');
    expect(redactForAudit(undefined)).toBeNull();
  });
});

describe('MFA crypto + TOTP', () => {
  const key = Buffer.alloc(32, 3).toString('base64');
  const crypto = new MfaCrypto(key);

  it('round-trips a secret bound to its user; another user or key cannot decrypt', () => {
    const sealed = crypto.encryptSecret('JBSWY3DPEHPK3PXP', 'user-a');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(crypto.decryptSecret(sealed, 'user-a')).toBe('JBSWY3DPEHPK3PXP');
    expect(() => crypto.decryptSecret(sealed, 'user-b')).toThrow();
    expect(() =>
      new MfaCrypto(Buffer.alloc(32, 4).toString('base64')).decryptSecret(sealed, 'user-a'),
    ).toThrow();
    expect(() => new MfaCrypto(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('hashes recovery codes per user with a keyed HMAC', () => {
    const [code = ''] = generateRecoveryCodes();
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    expect(formatRecoveryCode(code)).toMatch(/^.{5}-.{5}$/);
    expect(crypto.hashRecoveryCode('u1', code)).toBe(crypto.hashRecoveryCode('u1', code));
    expect(crypto.hashRecoveryCode('u1', code)).not.toBe(crypto.hashRecoveryCode('u2', code));
    expect(generateRecoveryCodes()).toHaveLength(10);
  });

  it('TOTP: ±1 step window, replay protection via afterTimeStep, otpauth URI', async () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const now = Math.floor(Date.now() / 1000);
    const step = await verifyTotp(secret, await totpCode(secret, now), null);
    expect(step).toBe(Math.floor(now / 30));
    expect(await verifyTotp(secret, await totpCode(secret, now - 30), null)).toBe(
      Math.floor((now - 30) / 30),
    );
    expect(await verifyTotp(secret, await totpCode(secret, now - 60), null)).toBeNull();
    expect(await verifyTotp(secret, await totpCode(secret, now), step)).toBeNull();
    expect(totpUri(secret, 'Elma Marketplace', 'ann@example.com')).toMatch(
      /^otpauth:\/\/totp\/Elma%20Marketplace:ann%40example\.com\?secret=[A-Z2-7]+/,
    );
  });
});
