import type { Metadata } from 'next';
import { pageLocale } from '@/i18n/page-locale';
import { LegalPage, legalMetadata } from '@/components/legal/legal-page';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return legalMetadata(await pageLocale(params), 'cookies');
}

/** Draft legal copy (decision G8) from `@repo/i18n` `legal.cookies`; prerendered for both locales. */
export default async function CookiesPage({ params }: Props) {
  return <LegalPage locale={await pageLocale(params)} page="cookies" />;
}
