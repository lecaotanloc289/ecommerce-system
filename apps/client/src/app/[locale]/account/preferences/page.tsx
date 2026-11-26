import type { Metadata } from 'next';
import { createWebTranslator } from '@repo/i18n';
import { pageLocale } from '@/i18n/page-locale';
import { AccountShell } from '@/components/account/account-shell';
import { VendorPreferenceList } from '@/components/account/vendor-preference-list';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = createWebTranslator(await pageLocale(params));
  return {
    title: `${t('customerCrm.preferences.title')} | ${t('common.brand')}`,
    robots: { index: false },
  };
}

/** Reads nothing on the server (the list loads in the browser) → prerendered per locale. */
export default async function PreferencesPage({ params }: Props) {
  await pageLocale(params);
  return (
    <AccountShell title="customerCrm.preferences.title">
      <VendorPreferenceList />
    </AccountShell>
  );
}
