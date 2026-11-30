import { describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '@repo/core';
import { exportFileName } from '../src/lib/account-data';
import { stepForError } from '../src/lib/checkout-errors';
import {
  COOKIE_CONSENT_MAX_AGE_SECONDS,
  cookieConsentAssignment,
  readCookieConsent,
} from '../src/lib/cookie-consent';
import { LEGAL_PAGES, RELATED_PAGES, legalContent, paragraphs } from '../src/lib/legal';
import { isLegalPath, needsTermsAcceptance } from '../src/lib/terms';

describe('legal pages (G8)', () => {
  it('every page has copy in both locales, sections in catalog order with anchors', () => {
    for (const page of Object.keys(LEGAL_PAGES) as (keyof typeof LEGAL_PAGES)[]) {
      for (const locale of ['vi', 'en'] as const) {
        const content = legalContent(locale, page);
        expect(content.title).not.toBe('');
        expect(content.sections.length).toBeGreaterThan(2);
        for (const section of content.sections) {
          expect(section.id).toMatch(/^[a-zA-Z]+$/);
          expect(section.paragraphs.length).toBeGreaterThan(0);
        }
      }
      // Same anchors in both languages, so a shared link (`/faq#payments`) works in either.
      expect(legalContent('vi', page).sections.map((s) => s.id)).toEqual(
        legalContent('en', page).sections.map((s) => s.id),
      );
    }
    expect(legalContent('en', 'faq').sections.map((s) => s.id)).toContain('payments');
  });

  it('related pages only point at existing pages, never at themselves', () => {
    for (const [page, related] of Object.entries(RELATED_PAGES)) {
      expect(related).not.toContain(page);
      for (const target of related) expect(LEGAL_PAGES[target]).toMatch(/^\/[a-z-]+$/);
    }
  });

  it('splits paragraphs on blank lines and drops empty ones', () => {
    expect(paragraphs('One.\n\nTwo.\n  \n\nThree.')).toEqual(['One.', 'Two.', 'Three.']);
    expect(paragraphs('  Only one  ')).toEqual(['Only one']);
    expect(paragraphs('\n\n')).toEqual([]);
  });
});

describe('cookie consent', () => {
  it('reads the stored choice among other cookies; unknown values count as no choice', () => {
    expect(readCookieConsent('')).toBeNull();
    expect(readCookieConsent('NEXT_LOCALE=vi; cookie_consent=all')).toBe('all');
    expect(readCookieConsent('cookie_consent=essential;NEXT_LOCALE=en')).toBe('essential');
    expect(readCookieConsent('cookie_consent=maybe')).toBeNull();
    expect(readCookieConsent('my_cookie_consent=all')).toBeNull();
  });

  it('stores the choice site-wide for six months, Secure on https', () => {
    expect(cookieConsentAssignment('all', true)).toBe(
      `cookie_consent=all; Path=/; Max-Age=${COOKIE_CONSENT_MAX_AGE_SECONDS}; SameSite=Lax; Secure`,
    );
    expect(cookieConsentAssignment('essential', false)).not.toContain('Secure');
    expect(COOKIE_CONSENT_MAX_AGE_SECONDS).toBe(180 * 86_400);
  });
});

describe('terms acceptance (G7)', () => {
  it('asks signed-in users who never accepted or accepted an older version', () => {
    expect(needsTermsAcceptance(null)).toBe(false);
    expect(needsTermsAcceptance({ termsAcceptedVersion: null })).toBe(true);
    expect(needsTermsAcceptance({ termsAcceptedVersion: '2000-01-01' })).toBe(true);
    expect(needsTermsAcceptance({ termsAcceptedVersion: TERMS_VERSION })).toBe(false);
  });

  it('stays out of the way on the legal pages', () => {
    expect(isLegalPath('/terms')).toBe(true);
    expect(isLegalPath('/privacy')).toBe(true);
    expect(isLegalPath('/checkout/review')).toBe(false);
  });

  it('a checkout refused for terms stays on the review step', () => {
    expect(stepForError('terms.error.not-accepted')).toBe('review');
    expect(stepForError('terms.error.version-mismatch')).toBe('review');
  });

  it('names the data download like the API attachment', () => {
    expect(exportFileName('01JD0000000000000000000001')).toBe(
      'elma-account-01JD0000000000000000000001.json',
    );
  });
});
