import {
  ANALYTICS_TIME_ZONE,
  type AnalyticsQuery,
  type AnalyticsRangeInfo,
  type Currency,
  Money,
  resolveAnalyticsRange,
} from '@repo/core';
import type { AnalyticsScope } from './analytics.repository';

/** The scope of one report: resolved range (Vietnam days), one currency, platform or one vendor. */
export function analyticsScope(
  query: AnalyticsQuery,
  currency: Currency,
  vendorId: string | null,
  now: Date = new Date(),
): AnalyticsScope {
  return { range: resolveAnalyticsRange(query, now), currency, vendorId };
}

/** The `AnalyticsRange` header every report response starts with. */
export function rangeInfo(scope: AnalyticsScope): AnalyticsRangeInfo {
  return {
    from: scope.range.from,
    to: scope.range.to,
    timeZone: ANALYTICS_TIME_ZONE,
    currency: scope.currency,
  };
}

/** Cache-key suffix naming everything a report depends on besides its kind. */
export function scopeKey(scope: AnalyticsScope): string {
  return `${scope.vendorId ?? 'platform'}:${scope.range.from}:${scope.range.to}:${scope.currency}`;
}

/** `total / count` half-up, 0 without count (average order value). */
export function average(total: Money, count: number): Money {
  return count === 0 ? Money.zero(total.currency) : Money.divide(total, count, 'half-up');
}
