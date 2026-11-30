import { describe, expect, it } from 'vitest';
import { APP_LOCALES } from '../src/locale';
import { messages } from '../src/translator';

/** Long-form legal pages (decision G8): every page has a title, intro and non-empty sections. */
const PAGES = [
  'terms',
  'privacy',
  'cookies',
  'returnsPolicy',
  'shippingPolicy',
  'sellerAgreement',
  'about',
  'contact',
  'faq',
] as const;

describe('legal pages copy', () => {
  it.each(APP_LOCALES)('%s: every page is complete and listed in the nav labels', (locale) => {
    const legal = messages[locale].legal;
    expect(legal.draftNotice.length).toBeGreaterThan(20);
    for (const page of PAGES) {
      const content = legal[page];
      expect(content.title.trim()).not.toBe('');
      expect(content.intro.trim()).not.toBe('');
      expect(legal.nav[page].trim()).not.toBe('');
      const sections = Object.values(content.sections);
      expect(sections.length).toBeGreaterThan(2);
      for (const section of sections) {
        expect(section.title.trim()).not.toBe('');
        expect(section.body.trim()).not.toBe('');
        // Braces would be read as interpolation placeholders by `t()`.
        expect(section.body).not.toMatch(/[{}]/);
      }
    }
  });

  it('the FAQ has a payments answer (the footer "Payment methods" link targets it)', () => {
    expect(messages.en.legal.faq.sections.payments.title).toMatch(/payment/i);
    expect(messages.vi.legal.faq.sections.payments.body).toMatch(/VNPay/);
  });
});
