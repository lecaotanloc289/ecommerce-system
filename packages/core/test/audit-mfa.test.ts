import { describe, expect, it } from 'vitest';
import {
  AuditLogListQuerySchema,
  AuditLogSchema,
  ERROR_HTTP_STATUS,
  isRecoveryCode,
  isTotpCode,
  MfaChallengeSchema,
  MfaEnrollmentSchema,
  MfaResetSchema,
  MfaTotpBodySchema,
  normalizeRecoveryCode,
  UserSessionSchema,
  VendorAuditLogListQuerySchema,
} from '../src';

const ID = '01J9ZQ4V6N5X8Y7W3T2R1P0M9K';

describe('MFA schemas', () => {
  it('accepts a 6-digit TOTP code only for enrolment confirmation', () => {
    expect(MfaTotpBodySchema.parse({ code: ' 123456 ' }).code).toBe('123456');
    expect(MfaTotpBodySchema.safeParse({ code: '12345' }).success).toBe(false);
    expect(MfaTotpBodySchema.safeParse({ code: 'ABCDE-FGHJK' }).success).toBe(false);
  });

  it('a challenge takes a TOTP code or a recovery code', () => {
    expect(MfaChallengeSchema.safeParse({ code: '000111' }).success).toBe(true);
    expect(MfaChallengeSchema.safeParse({ code: 'abcde-fghjk' }).success).toBe(true);
    expect(MfaChallengeSchema.safeParse({ code: 'ABCDE-FGHJ0' }).success).toBe(false); // 0 not in alphabet
    expect(MfaChallengeSchema.safeParse({ code: '' }).success).toBe(false);
  });

  it('normalises recovery codes and tells codes apart', () => {
    expect(normalizeRecoveryCode(' abcde-fghjk ')).toBe('ABCDEFGHJK');
    expect(isRecoveryCode('ABCDE FGHJK')).toBe(true);
    expect(isRecoveryCode('ABCDEFGHJ')).toBe(false);
    expect(isTotpCode('654321')).toBe(true);
    expect(isTotpCode('6543210')).toBe(false);
  });

  it('enrolment exposes an otpauth TOTP URI; a reset needs a reason', () => {
    expect(
      MfaEnrollmentSchema.safeParse({ secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/x' })
        .success,
    ).toBe(true);
    expect(
      MfaEnrollmentSchema.safeParse({ secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'https://x' })
        .success,
    ).toBe(false);
    expect(MfaResetSchema.safeParse({ reason: ' lost phone ' }).success).toBe(true);
    expect(MfaResetSchema.safeParse({ reason: 'x' }).success).toBe(false);
  });

  it('wrong codes are 422, never 401 (the SDK would refresh and replay a 401)', () => {
    expect(ERROR_HTTP_STATUS['auth.error.mfa-code-invalid']).toBe(422);
    expect(ERROR_HTTP_STATUS['auth.error.mfa-required']).toBe(403);
    expect(ERROR_HTTP_STATUS['auth.error.mfa-locked']).toBe(429);
  });
});

describe('session schema', () => {
  it('allows legacy sessions without metadata', () => {
    expect(
      UserSessionSchema.safeParse({
        id: ID,
        app: null,
        createdAt: null,
        lastUsedAt: null,
        ip: null,
        userAgent: null,
        mfaVerified: false,
        current: false,
      }).success,
    ).toBe(true);
    expect(UserSessionSchema.safeParse({ id: 'nope' }).success).toBe(false);
  });
});

describe('audit log schemas', () => {
  it('list query: blank filters are absent, from must not be after to', () => {
    const parsed = AuditLogListQuerySchema.parse({ action: '  ', targetId: ' x ', limit: '5' });
    expect(parsed).toMatchObject({ limit: 5, targetId: 'x' });
    expect(parsed.action).toBeUndefined();
    expect(
      AuditLogListQuerySchema.safeParse({
        from: '2026-11-30T00:00:00+07:00',
        to: '2026-11-29T00:00:00Z',
      }).success,
    ).toBe(false);
    expect(AuditLogListQuerySchema.safeParse({ actorId: 'not-a-ulid' }).success).toBe(false);
  });

  it('the vendor query has no vendor / target filters', () => {
    const parsed = VendorAuditLogListQuerySchema.parse({ vendorId: ID, action: 'vendor.' });
    expect(parsed).not.toHaveProperty('vendorId');
    expect(parsed.action).toBe('vendor.');
  });

  it('parses a row', () => {
    expect(
      AuditLogSchema.safeParse({
        id: ID,
        actorId: ID,
        actorName: 'Ann',
        actorEmail: null,
        actorRoles: ['PLATFORM_ADMIN'],
        vendorId: null,
        action: 'vendor.suspend',
        targetType: 'vendor',
        targetId: ID,
        requestId: 'req-1',
        ip: null,
        metadata: { method: 'POST' },
        createdAt: '2026-11-30T00:00:00.000Z',
      }).success,
    ).toBe(true);
  });
});
