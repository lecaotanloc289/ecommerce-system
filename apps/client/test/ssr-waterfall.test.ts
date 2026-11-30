import { isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported up front (vi.mock below is hoisted above them): loading a page is slow under a busy
// test run and must not count against a test's timeout.
import HomePage from '@/app/[locale]/page';
import CategoryPage from '@/app/[locale]/categories/[slug]/page';
import ProductPage from '@/app/[locale]/product/[slug]/page';
import SearchPage from '@/app/[locale]/search/page';
import VendorPage, { generateMetadata as vendorMetadata } from '@/app/[locale]/vendors/[slug]/page';

/**
 * SSR round trips per catalog page: every server read (`@/lib/api/server`) is faked to answer
 * after ROUND ms of fake time, so the time a read starts says how many API round trips came
 * before it. A page whose reads all start at 0 costs one round trip of API latency.
 */
const ROUND = 100;
const calls: { name: string; args: unknown[]; at: number }[] = [];
let t0 = 0;

const fixtures = {
  getProduct: { id: 'p1', slug: 'phone', categoryIds: ['c2'] },
  getCategoryTree: {
    items: [{ id: 'c1', slug: 'tech', children: [{ id: 'c2', slug: 'phones', children: [] }] }],
  },
  getProductReviews: { items: [], nextCursor: null },
  listProducts: { items: [], nextCursor: null },
  searchProducts: { items: [], nextCursor: null },
  getCategory: { id: 'c2', slug: 'phones', name: 'Phones', children: [], breadcrumb: [] },
  getPublicSettings: { defaultCurrency: 'VND' },
  getVendor: {
    slug: 'shop',
    displayName: 'Shop',
    description: null,
    logoUrl: null,
    products: { items: [], nextCursor: null },
  },
} as const;

function fakeRead(name: keyof typeof fixtures) {
  return (...args: unknown[]) => {
    calls.push({ name, args, at: Date.now() - t0 });
    return new Promise((resolve) => setTimeout(() => resolve(fixtures[name]), ROUND));
  };
}

vi.mock('@/lib/api/server', () => ({
  getProduct: fakeRead('getProduct'),
  getCategoryTree: fakeRead('getCategoryTree'),
  getProductReviews: fakeRead('getProductReviews'),
  listProducts: fakeRead('listProducts'),
  searchProducts: fakeRead('searchProducts'),
  getCategory: fakeRead('getCategory'),
  getPublicSettings: fakeRead('getPublicSettings'),
  getVendor: fakeRead('getVendor'),
}));
vi.mock('@/i18n/page-locale', () => ({
  pageLocale: async (params: Promise<{ locale: 'vi' | 'en' }>) => (await params).locale,
}));
vi.mock('@/i18n/navigation', () => ({
  Link: () => null,
  redirect: () => {
    throw new Error('unexpected redirect');
  },
}));

/** An `async function` (a server component), told apart by its built-in `AsyncFunction` tag. */
function isAsyncFunction(value: unknown): value is (props: unknown) => Promise<ReactNode> {
  return Object.prototype.toString.call(value) === '[object AsyncFunction]';
}

function isNodeArray(value: ReactNode): value is readonly ReactNode[] {
  return Array.isArray(value);
}

/** Await a server tree: call every async (server) component in it, as the RSC renderer would. */
async function renderServer(node: ReactNode | Promise<ReactNode>): Promise<void> {
  const value = await node;
  if (isNodeArray(value)) {
    for (const child of value) await renderServer(child);
    return;
  }
  if (!isValidElement<{ children?: ReactNode }>(value)) return;
  if (isAsyncFunction(value.type)) {
    await renderServer(value.type(value.props));
    return;
  }
  await renderServer(value.props.children);
}

async function measure(render: () => Promise<ReactNode>) {
  calls.length = 0;
  t0 = Date.now();
  const done = renderServer(render());
  await vi.runAllTimersAsync();
  await done;
  return {
    rounds: Math.max(...calls.map((c) => c.at / ROUND)) + 1,
    calls: calls.map((c) => `${c.name}@${c.at / ROUND}`),
  };
}

const params = <T extends object>(p: T) => Promise.resolve({ locale: 'en' as const, ...p });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('SSR API round trips', () => {
  it('product page: product + category tree together, then reviews + related', async () => {
    const result = await measure(() => ProductPage({ params: params({ slug: 'phone' }) }));
    expect(result.calls.sort()).toEqual(
      ['getCategoryTree@0', 'getProduct@0', 'getProductReviews@1', 'listProducts@1'].sort(),
    );
    expect(result.rounds).toBe(2);
  });

  it('category page without a price filter: one round trip', async () => {
    const result = await measure(() =>
      CategoryPage({ params: params({ slug: 'phones' }), searchParams: Promise.resolve({}) }),
    );
    expect(result.calls.sort()).toEqual(
      ['getCategory@0', 'getPublicSettings@0', 'listProducts@0'].sort(),
    );
    expect(result.rounds).toBe(1);
  });

  it('category page with a price bound: the list waits for the currency', async () => {
    const result = await measure(() =>
      CategoryPage({
        params: params({ slug: 'phones' }),
        searchParams: Promise.resolve({ min: '100000' }),
      }),
    );
    expect(result.rounds).toBe(2);
    const list = calls.find((c) => c.name === 'listProducts');
    expect(list?.args[0]).toMatchObject({ categorySlug: 'phones', minPrice: 100000 });
  });

  it.each([{}, { sort: 'price_asc' }])(
    'vendor page %o: one round trip, metadata asks for the same shop read',
    async (query) => {
      const props = { params: params({ slug: 'shop' }), searchParams: Promise.resolve(query) };
      // Next renders the metadata and the page concurrently.
      const result = await measure(async () => {
        const [, element] = await Promise.all([vendorMetadata(props), VendorPage(props)]);
        return element;
      });
      expect(result.rounds).toBe(1);
      // `getVendor` memoizes per request on its arguments: equal arguments = one API call.
      const reads = calls.filter((c) => c.name === 'getVendor').map((c) => JSON.stringify(c.args));
      expect(reads).toHaveLength(2);
      expect(new Set(reads).size).toBe(1);
    },
  );

  it('search page without a query: settings and the list in one round trip', async () => {
    const result = await measure(() =>
      SearchPage({ params: params({}), searchParams: Promise.resolve({ sort: 'rating' }) }),
    );
    expect(result.calls.sort()).toEqual(['getPublicSettings@0', 'listProducts@0'].sort());
    expect(result.rounds).toBe(1);
  });

  it('home page: every read in one round trip', async () => {
    const result = await measure(() => HomePage({ params: params({}) }));
    expect(result.rounds).toBe(1);
    expect(result.calls).toHaveLength(4);
  });
});
