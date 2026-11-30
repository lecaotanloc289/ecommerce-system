import { describe, expect, it } from 'vitest';
import {
  AcceptTermsSchema,
  AccountDeleteSchema,
  AccountExportSchema,
  MeResponseSchema,
  PlatformUserBanSchema,
  PlatformUserSchema,
  SELLER_AGREEMENT_VERSION,
  TERMS_VERSION,
  UserStatusSchema,
} from '../src';
import { ulid } from './fixtures';

const NOW = '2026-11-30T00:00:00.000Z';

describe('account & legal schemas (G7)', () => {
  it('pins dated legal versions', () => {
    expect(TERMS_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(SELLER_AGREEMENT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('accept-terms needs a non-blank version', () => {
    expect(AcceptTermsSchema.parse({ version: ` ${TERMS_VERSION} ` }).version).toBe(TERMS_VERSION);
    expect(AcceptTermsSchema.safeParse({ version: ' ' }).success).toBe(false);
    expect(AcceptTermsSchema.safeParse({}).success).toBe(false);
  });

  it('account deletion requires confirm: true', () => {
    expect(AccountDeleteSchema.safeParse({ confirm: true }).success).toBe(true);
    expect(AccountDeleteSchema.safeParse({ confirm: false }).success).toBe(false);
    expect(AccountDeleteSchema.safeParse({}).success).toBe(false);
  });

  it('ban needs a trimmed 1..500 reason', () => {
    expect(PlatformUserBanSchema.parse({ reason: ' spam ' }).reason).toBe('spam');
    expect(PlatformUserBanSchema.safeParse({ reason: '' }).success).toBe(false);
    expect(PlatformUserBanSchema.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
  });

  it('user status mirrors ACTIVE / BANNED / DELETED', () => {
    expect(UserStatusSchema.options).toEqual(['ACTIVE', 'BANNED', 'DELETED']);
    expect(
      PlatformUserSchema.safeParse({
        id: ulid(1),
        email: null,
        name: '',
        roles: [],
        createdAt: NOW,
        status: 'GONE',
      }).success,
    ).toBe(false);
  });

  it('me carries the accepted terms version (null = never)', () => {
    const me = {
      id: ulid(1),
      email: null,
      name: 'An',
      avatarUrl: null,
      primaryLocale: 'VI',
      roles: ['CUSTOMER'],
      vendorId: null,
      termsAcceptedVersion: null,
    };
    expect(MeResponseSchema.parse(me).termsAcceptedVersion).toBeNull();
    const { termsAcceptedVersion: _omitted, ...withoutTerms } = me;
    expect(MeResponseSchema.safeParse(withoutTerms).success).toBe(false);
  });

  it('parses a minimal export and rejects a missing section', () => {
    const empty = {
      exportedAt: NOW,
      profile: {
        id: ulid(1),
        email: 'an@example.com',
        name: 'An',
        avatarUrl: null,
        primaryLocale: 'EN',
        status: 'ACTIVE',
        termsVersion: TERMS_VERSION,
        termsAcceptedAt: NOW,
        createdAt: NOW,
      },
      oauthIdentities: [{ provider: 'GOOGLE', emailVerified: true, createdAt: NOW }],
      roles: [{ role: 'CUSTOMER', vendorId: null }],
      addresses: [],
      cartItems: [],
      orders: [],
      zaloOptInOrderIds: [ulid(3)],
      payments: [
        {
          id: ulid(4),
          orderId: ulid(3),
          attemptNo: 1,
          provider: 'VNPAY',
          status: 'CONFIRMED',
          amount: { amount: 100_000, currency: 'VND' },
          clientIp: '203.0.113.7',
          createdAt: NOW,
        },
      ],
      refunds: [
        {
          id: ulid(5),
          paymentId: ulid(4),
          subOrderId: null,
          status: 'SUCCEEDED',
          amount: { amount: 100_000, currency: 'VND' },
          createdAt: NOW,
        },
      ],
      couponRedemptions: [],
      reviews: [],
      notifications: [],
      vendorPreferences: [],
      consentEvents: [
        {
          vendorId: ulid(2),
          action: 'MARKETING_OPT_OUT',
          source: 'ACCOUNT_DELETION',
          createdAt: NOW,
        },
      ],
      vendorApplications: [],
    };
    expect(AccountExportSchema.parse(empty).profile.status).toBe('ACTIVE');
    const { orders: _orders, ...missing } = empty;
    expect(AccountExportSchema.safeParse(missing).success).toBe(false);
    const { payments: _payments, ...noPayments } = empty;
    expect(AccountExportSchema.safeParse(noPayments).success).toBe(false);
  });
});
