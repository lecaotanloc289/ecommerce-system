import { messages, type AppLocale } from '@repo/i18n';

/**
 * Legal and help pages (decision G8). The copy is long-form text in `@repo/i18n` under
 * `legal.<id>` (a draft that needs a lawyer's review before launch); this module only knows which
 * pages exist, where they live and how to split their text.
 */
export const LEGAL_PAGES = {
  terms: '/terms',
  privacy: '/privacy',
  cookies: '/cookies',
  returnsPolicy: '/returns-policy',
  shippingPolicy: '/shipping-policy',
  sellerAgreement: '/seller-agreement',
  about: '/about',
  contact: '/contact',
  faq: '/faq',
} as const;

export type LegalPageId = keyof typeof LEGAL_PAGES;

/** Pages linked under each page body ("Related pages"). */
export const RELATED_PAGES: Readonly<Record<LegalPageId, readonly LegalPageId[]>> = {
  terms: ['privacy', 'returnsPolicy', 'shippingPolicy'],
  privacy: ['terms', 'cookies', 'contact'],
  cookies: ['privacy', 'terms'],
  returnsPolicy: ['shippingPolicy', 'terms', 'contact'],
  shippingPolicy: ['returnsPolicy', 'faq'],
  sellerAgreement: ['terms', 'privacy'],
  about: ['contact', 'faq'],
  contact: ['faq', 'privacy'],
  faq: ['contact', 'returnsPolicy', 'shippingPolicy'],
};

export interface LegalSection {
  /** Anchor id (`#payments`), the catalog key of the section. */
  id: string;
  title: string;
  paragraphs: string[];
}

export interface LegalContent {
  title: string;
  description: string;
  intro: string;
  sections: LegalSection[];
}

/** A section body's paragraphs: separated by a blank line, trimmed, empty ones dropped. */
export function paragraphs(body: string): string[] {
  return body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
}

/** The page's copy in `locale`, sections in catalog order. */
export function legalContent(locale: AppLocale, page: LegalPageId): LegalContent {
  const content = messages[locale].legal[page];
  const sections: Readonly<Record<string, { title: string; body: string }>> = content.sections;
  return {
    title: content.title,
    description: content.description,
    intro: content.intro,
    sections: Object.entries(sections).map(([id, section]) => ({
      id,
      title: section.title,
      paragraphs: paragraphs(section.body),
    })),
  };
}
