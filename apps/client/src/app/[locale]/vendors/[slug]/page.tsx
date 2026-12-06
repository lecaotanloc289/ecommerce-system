import type { Metadata } from 'next';
import { createWebTranslator, type AppLocale } from '@repo/i18n';
import { pageLocale } from '@/i18n/page-locale';
import { Container } from '@/components/layout/container';
import { Breadcrumb } from '@/components/common/breadcrumb';
import { CATALOG_PAGE_SIZE, CatalogListing } from '@/components/product/catalog-listing';
import { ProductImage } from '@/components/product/product-image';
import { getPublicSettings, getVendor } from '@/lib/api/server';
import { resolveCatalogFilters, type SearchParamsRecord } from '@/lib/catalog-query';
import { catalogMetadata } from '@/lib/metadata';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<SearchParamsRecord>;
};

/**
 * The shop with this URL's filters + the platform currency, in one API round trip unless a
 * price bound needs the currency first. The metadata and the page call it with equal arguments,
 * so the per-request memo of `getVendor` / `getPublicSettings` makes it one read of each.
 */
async function loadShop(slug: string, locale: AppLocale, query: SearchParamsRecord) {
  const settings = getPublicSettings();
  const pendingFilters = resolveCatalogFilters(query, async () => (await settings).defaultCurrency);
  const [{ defaultCurrency: currency }, filters, vendor] = await Promise.all([
    settings,
    pendingFilters,
    pendingFilters.then((f) => getVendor(slug, { locale, limit: CATALOG_PAGE_SIZE, ...f })),
  ]);
  return { currency, filters, vendor };
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const locale = await pageLocale(params);
  const { slug } = await params;
  const { vendor } = await loadShop(slug, locale, await searchParams);
  const t = createWebTranslator(locale);
  return catalogMetadata({
    title: `${vendor.displayName} | ${t('common.brand')}`,
    description: vendor.description ?? t('vendor.metaDescription', { name: vendor.displayName }),
    image: vendor.logoUrl,
  });
}

/** Public shop page: header + the shop's products (sort / price filters, load more). */
export default async function VendorPage({ params, searchParams }: Props) {
  const locale = await pageLocale(params);
  const { slug } = await params;
  const t = createWebTranslator(locale);
  const { currency, filters, vendor } = await loadShop(slug, locale, await searchParams);
  // Shop profile (T11.3): texts already resolved to this locale by the API (en → vi fallback).
  const policies = [
    { key: 'returnPolicy', label: t('vendor.returnPolicy'), text: vendor.returnPolicy },
    { key: 'shippingPolicy', label: t('vendor.shippingPolicy'), text: vendor.shippingPolicy },
    { key: 'supportHours', label: t('vendor.supportHours'), text: vendor.supportHours },
  ].filter((p): p is { key: string; label: string; text: string } => p.text !== null);

  return (
    <div className="flex flex-col">
      <section className="border-b border-border-subtle bg-bg-muted/30">
        {vendor.bannerUrl ? (
          <Container className="pt-6">
            <ProductImage
              src={vendor.bannerUrl}
              alt={vendor.displayName}
              loading="eager"
              className="aspect-[4/1] w-full rounded-lg object-cover"
            />
          </Container>
        ) : null}
        <Container className="flex flex-col gap-4 py-8 lg:py-10">
          <Breadcrumb
            label={t('catalog.breadcrumb')}
            items={[{ label: t('common.home'), href: '/' }, { label: vendor.displayName }]}
          />
          <div className="flex items-center gap-4">
            <ProductImage
              src={vendor.logoUrl}
              alt={vendor.displayName}
              loading="eager"
              className="size-16 shrink-0 rounded-full border border-border-subtle lg:size-20"
            />
            <div className="min-w-0">
              <h1 className="font-heading text-h4 font-bold tracking-tight text-text-primary lg:text-h3">
                {vendor.displayName}
              </h1>
              {vendor.description ? (
                <p className="mt-1 max-w-2xl text-body-m text-text-muted">{vendor.description}</p>
              ) : null}
            </div>
          </div>
        </Container>
      </section>

      {policies.length > 0 ? (
        <Container as="section" className="pt-8" aria-labelledby="shop-policies">
          <h2
            id="shop-policies"
            className="mb-4 font-heading text-h5 font-semibold text-text-primary"
          >
            {t('vendor.policies')}
          </h2>
          <dl className="grid gap-4 md:grid-cols-3">
            {policies.map((policy) => (
              <div
                key={policy.key}
                className="rounded-lg border border-border-subtle bg-bg-elevated p-4"
              >
                <dt className="text-body-m font-semibold text-text-primary">{policy.label}</dt>
                <dd className="mt-1 whitespace-pre-line text-body-s text-text-muted">
                  {policy.text}
                </dd>
              </div>
            ))}
          </dl>
        </Container>
      ) : null}

      <Container as="section" className="py-8 lg:py-12">
        <h2 className="mb-6 font-heading text-h5 font-semibold text-text-primary">
          {t('vendor.products')}
        </h2>
        <CatalogListing
          page={vendor.products}
          filters={filters}
          currency={currency}
          feed={{ kind: 'vendor', locale, vendorSlug: vendor.slug, filters }}
        />
      </Container>
    </div>
  );
}
