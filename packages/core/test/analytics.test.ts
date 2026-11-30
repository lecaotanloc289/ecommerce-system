import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors';
import {
  ANALYTICS_MAX_RANGE_DAYS,
  AnalyticsQuerySchema,
  AnalyticsTopQuerySchema,
  VendorAnalyticsSummarySchema,
  addCalendarDays,
  analyticsDays,
  calendarDaysBetween,
  resolveAnalyticsRange,
  vietnamTodayIso,
} from '../src/schemas/analytics';

const vnd = (amount: number) => ({ amount, currency: 'VND' as const });

function validationReason(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    if (error instanceof DomainError) {
      expect(error.code).toBe('common.error.validation-failed');
      return error.params['reason'];
    }
  }
  throw new Error('expected a validation error');
}

describe('calendar day helpers', () => {
  it('adds days across month, year and leap-day boundaries', () => {
    expect(addCalendarDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addCalendarDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(calendarDaysBetween('2026-11-01', '2026-11-30')).toBe(29);
  });

  it('takes today in Vietnam time, not UTC', () => {
    // 17:30 UTC on Nov 29 is 00:30 on Nov 30 in Vietnam (UTC+7).
    expect(vietnamTodayIso(new Date('2026-11-29T17:30:00Z'))).toBe('2026-11-30');
    expect(vietnamTodayIso(new Date('2026-11-29T16:59:59Z'))).toBe('2026-11-29');
  });
});

describe('resolveAnalyticsRange', () => {
  const now = new Date('2026-11-30T05:00:00Z');

  it('defaults to the last 30 days up to today (Vietnam)', () => {
    expect(resolveAnalyticsRange({}, now)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveAnalyticsRange({ from: '2026-11-20' }, now)).toEqual({
      from: '2026-11-20',
      to: '2026-11-30',
    });
    expect(resolveAnalyticsRange({ to: '2026-10-31' }, now)).toEqual({
      from: '2026-10-02',
      to: '2026-10-31',
    });
  });

  it('accepts a single day and the longest range', () => {
    expect(resolveAnalyticsRange({ from: '2026-11-05', to: '2026-11-05' }, now)).toEqual({
      from: '2026-11-05',
      to: '2026-11-05',
    });
    const to = '2026-11-30';
    const from = addCalendarDays(to, -(ANALYTICS_MAX_RANGE_DAYS - 1));
    expect(resolveAnalyticsRange({ from, to }, now)).toEqual({ from, to });
  });

  it('rejects an inverted or too long range', () => {
    expect(
      validationReason(() => resolveAnalyticsRange({ from: '2026-11-02', to: '2026-11-01' }, now)),
    ).toBe('after-to');
    const from = addCalendarDays('2026-11-30', -ANALYTICS_MAX_RANGE_DAYS);
    expect(validationReason(() => resolveAnalyticsRange({ from, to: '2026-11-30' }, now))).toBe(
      'range-too-long',
    );
  });

  it('lists every day of the range', () => {
    expect(analyticsDays({ from: '2026-11-29', to: '2026-12-02' })).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]);
  });
});

describe('analytics schemas', () => {
  it('parses the query (dates, currency, top limit + locale defaults)', () => {
    expect(AnalyticsQuerySchema.parse({ from: '2026-11-01', currency: 'USD' })).toEqual({
      from: '2026-11-01',
      currency: 'USD',
    });
    expect(AnalyticsTopQuerySchema.parse({ limit: '5' })).toEqual({ limit: 5, locale: 'vi' });
    expect(AnalyticsTopQuerySchema.parse({})).toMatchObject({ limit: 10 });
  });

  it('rejects malformed dates, unknown currencies and out-of-range limits', () => {
    expect(AnalyticsQuerySchema.safeParse({ from: '2026-13-01' }).success).toBe(false);
    expect(AnalyticsQuerySchema.safeParse({ from: '2026-11-01T00:00:00Z' }).success).toBe(false);
    expect(AnalyticsQuerySchema.safeParse({ currency: 'EUR' }).success).toBe(false);
    expect(AnalyticsTopQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(AnalyticsTopQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });

  it('a vendor summary carries earnings or null (staff)', () => {
    const base = {
      from: '2026-11-01',
      to: '2026-11-30',
      timeZone: 'Asia/Ho_Chi_Minh',
      currency: 'VND',
      sales: vnd(100),
      orders: 1,
      averageOrderValue: vnd(100),
      unitsSold: 2,
      customers: 1,
      refunds: vnd(0),
      refundedOrders: 0,
      netSales: vnd(100),
    };
    expect(VendorAnalyticsSummarySchema.safeParse({ ...base, earnings: null }).success).toBe(true);
    expect(
      VendorAnalyticsSummarySchema.safeParse({
        ...base,
        earnings: { commission: vnd(10), net: vnd(90), paidOut: vnd(0) },
      }).success,
    ).toBe(true);
    expect(
      VendorAnalyticsSummarySchema.safeParse({ ...base, timeZone: 'UTC', earnings: null }).success,
    ).toBe(false);
  });
});
