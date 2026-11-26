import { useQuery } from '@tanstack/react-query';
import { VendorProductPageSchema, type VendorProductSummary } from '@repo/core';
import { Checkbox, Label } from '@repo/ui';
import { api } from '@/auth/session';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';

/** Sanity bound of the API (`CreateLiveSessionSchema` / `ReplaceLiveSessionProductsSchema`). */
export const MAX_LIVE_PRODUCTS = 50;

/**
 * The shop's newest 100 products (one page, the API maximum): names for the line-up and the
 * ACTIVE ones for the picker. A line-up product outside that page shows as "Product <id>".
 */
export function useLiveProductCatalog() {
  return useQuery({
    queryKey: ['vendor', 'products', 'live-catalog'],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/products', { params: { query: { limit: 100 } } })).then(
        (data) => VendorProductPageSchema.parse(data).items,
      ),
  });
}

export function productName(
  products: readonly VendorProductSummary[] | undefined,
  productId: string,
  fallback: (id: string) => string,
): string {
  return products?.find((product) => product.id === productId)?.name ?? fallback(productId);
}

/**
 * Checkbox list of ACTIVE products; the selection keeps the order they were ticked in. Products
 * already in the line-up that are no longer ACTIVE (or not in the catalog page) stay listed, so
 * the vendor can untick them (the API refuses to save an inactive one).
 */
export function LiveProductPicker({
  products,
  selected,
  onChange,
}: {
  products: readonly VendorProductSummary[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const { t } = useLocale();
  const nameOf = (id: string) =>
    productName(products, id, (unknownId) => t('admin.live.products.unknown', { id: unknownId }));
  const activeIds: string[] = products.filter((p) => p.status === 'ACTIVE').map((p) => p.id);
  const options = [...activeIds, ...selected.filter((id) => !activeIds.includes(id))];
  const isFull = selected.length >= MAX_LIVE_PRODUCTS;
  const names = selected.map(nameOf);

  function toggle(id: string, checked: boolean) {
    onChange(
      checked ? [...selected.filter((v) => v !== id), id] : selected.filter((v) => v !== id),
    );
  }

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-body-m font-medium text-text-primary">
        {t('admin.live.picker.legend')}
      </legend>
      <p className="text-body-s text-text-muted">
        {t('admin.live.picker.hint', { max: MAX_LIVE_PRODUCTS })}
      </p>
      {options.length === 0 ? (
        <p className="text-body-s text-text-muted">{t('admin.live.picker.noActiveProducts')}</p>
      ) : (
        <div className="flex max-h-64 flex-col gap-2 overflow-y-auto rounded-md border border-border-subtle p-3">
          {options.map((productId) => {
            const checked = selected.includes(productId);
            const id = `live-product-${productId}`;
            return (
              <div key={productId} className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  checked={checked}
                  disabled={!checked && isFull}
                  onCheckedChange={(next) => toggle(productId, next === true)}
                />
                <Label htmlFor={id}>{nameOf(productId)}</Label>
              </div>
            );
          })}
        </div>
      )}
      {names.length > 0 ? (
        <p className="text-body-s text-text-body">
          {t('admin.live.picker.order', { names: names.join(' → ') })}
        </p>
      ) : null}
    </fieldset>
  );
}
