import { SubOrderRefundReasonSchema } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { REFUND_REASON_KEYS, createTranslator } from '../src';

describe('refund reason copy (T11.2)', () => {
  it.each(['vi', 'en'] as const)('every SubOrderRefundReason has %s text', (locale) => {
    const t = createTranslator(locale);
    for (const reason of SubOrderRefundReasonSchema.options) {
      const key = REFUND_REASON_KEYS[reason];
      expect(t(key)).not.toBe(key);
    }
  });
});
