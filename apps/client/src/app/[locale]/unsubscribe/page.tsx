import type { Metadata } from 'next';
import { createWebTranslator } from '@repo/i18n';
import { pageLocale } from '@/i18n/page-locale';
import { Container } from '@/components/layout/container';
import { UnsubscribePanel } from '@/components/unsubscribe/unsubscribe-panel';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = createWebTranslator(await pageLocale(params));
  return {
    title: `${t('customerCrm.unsubscribe.title')} | ${t('common.brand')}`,
    robots: { index: false, follow: false },
    // The URL carries the unsubscribe token: never send it as a Referer (also set as an HTTP
    // header for this route in next.config.ts).
    referrer: 'no-referrer',
  };
}

/**
 * Public CRM unsubscribe page (`?token=&scope=` from the email footer). Prerendered: the query
 * string is read in the browser only (`UnsubscribePanel`), the HTML never contains the token.
 */
export default async function UnsubscribePage({ params }: Props) {
  await pageLocale(params);
  return (
    <Container as="section" className="py-10 lg:py-16">
      <UnsubscribePanel />
    </Container>
  );
}
