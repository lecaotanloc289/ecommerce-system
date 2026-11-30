import { ulid } from 'ulid';
import {
  type TestApp,
  createTestApp,
  makeAddress,
  makeCategory,
  makePlatformSettings,
  makeProduct,
  makeShippingMethod,
  makeUser,
  makeVendor,
} from '../support';

interface Category {
  id: string;
  parentId: string | null;
  sortOrder: number;
  commissionBpsOverride: number | null;
  translations: {
    vi: { name: string; slug: string } | null;
    en: { name: string; slug: string } | null;
  };
  productCount: number;
  archivedAt: string | null;
}
interface ErrorBody {
  errorCode: string;
  params?: Record<string, unknown>;
}

type User = Parameters<TestApp['authHeader']>[0];

describe('platform categories + vendor commission (Testcontainers, T11.3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  async function call(
    user: User | null,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    idempotencyKey: string = ulid(),
  ) {
    const headers: Record<string, string> = user ? { ...(await t.authHeader(user)) } : {};
    if (method !== 'GET') headers['idempotency-key'] = idempotencyKey;
    const res = await t.app.inject({
      method,
      url: `/v1${url}`,
      headers,
      ...(payload && { payload }),
    });
    const body: unknown = res.body ? res.json() : null;
    return { status: res.statusCode, body, headers: res.headers };
  }
  const asCategory = (v: unknown) => v as Category;
  const asError = (v: unknown) => v as ErrorBody;
  const admin = () => makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
  const body = (slug: string, extra: object = {}) => ({
    translations: { vi: { name: `${slug} vi`, slug: `${slug}-vi` }, en: { name: slug, slug } },
    commissionBpsOverride: null,
    ...extra,
  });

  async function create(user: User, slug: string, extra: object = {}): Promise<Category> {
    const res = await call(user, 'POST', '/platform/categories', body(slug, extra));
    expect(res.status).toBe(201);
    return asCategory(res.body);
  }

  async function list(user: User): Promise<Category[]> {
    const res = await call(user, 'GET', '/platform/categories');
    expect(res.status).toBe(200);
    return (res.body as { items: Category[] }).items;
  }

  it('creates categories (last among siblings), lists them parents first, and replays a key', async () => {
    const a = await admin();
    const root = await create(a, 'fashion', { commissionBpsOverride: 1500 });
    const second = await create(a, 'home');
    const key = ulid();
    const first = await call(
      a,
      'POST',
      '/platform/categories',
      body('shirts', { parentId: root.id }),
      key,
    );
    const replay = await call(
      a,
      'POST',
      '/platform/categories',
      body('shirts', { parentId: root.id }),
      key,
    );
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const child = asCategory(first.body);

    expect(root).toMatchObject({ sortOrder: 0, commissionBpsOverride: 1500, parentId: null });
    expect(second.sortOrder).toBe(1);
    expect(child).toMatchObject({ parentId: root.id, sortOrder: 0, productCount: 0 });
    expect(child.translations).toEqual({
      vi: { name: 'shirts vi', slug: 'shirts-vi' },
      en: { name: 'shirts', slug: 'shirts' },
    });
    expect((await list(a)).map((c) => c.id)).toEqual([root.id, child.id, second.id]);
    expect(await t.db.category.count()).toBe(3);
  });

  it('refuses a slug already used in the same locale (409), on create and on update', async () => {
    const a = await admin();
    const fashion = await create(a, 'fashion');
    const home = await create(a, 'home');
    const clash = await call(a, 'POST', '/platform/categories', {
      translations: { vi: { name: 'X', slug: 'x-vi' }, en: { name: 'X', slug: 'fashion' } },
      commissionBpsOverride: null,
    });
    expect(clash.status).toBe(409);
    expect(asError(clash.body)).toEqual({
      errorCode: 'common.error.conflict',
      params: { field: 'slug', locale: 'EN' },
    });
    // The same slug in the OTHER locale is fine.
    const otherLocale = await call(a, 'POST', '/platform/categories', {
      translations: { vi: { name: 'Y', slug: 'fashion' }, en: { name: 'Y', slug: 'y' } },
      commissionBpsOverride: null,
    });
    expect(otherLocale.status).toBe(201);

    const update = await call(a, 'PUT', `/platform/categories/${home.id}`, body('fashion'));
    expect(update.status).toBe(409);
    // Keeping its own slugs is not a clash; the override is replaced.
    const own = await call(a, 'PUT', `/platform/categories/${fashion.id}`, {
      ...body('fashion'),
      commissionBpsOverride: 800,
    });
    expect(own.status).toBe(200);
    expect(asCategory(own.body).commissionBpsOverride).toBe(800);
  });

  it('adds missing translations to a legacy untranslated category on update', async () => {
    const a = await admin();
    const legacy = await t.db.category.create({ data: { id: ulid() } });
    const res = await call(a, 'PUT', `/platform/categories/${legacy.id}`, body('legacy'));
    expect(res.status).toBe(200);
    expect(asCategory(res.body).translations.en).toEqual({ name: 'legacy', slug: 'legacy' });
  });

  it('moves a category under another and reorders siblings, refusing cycles (422)', async () => {
    const a = await admin();
    const root = await create(a, 'root');
    const child = await create(a, 'child', { parentId: root.id });
    const grandchild = await create(a, 'grandchild', { parentId: child.id });
    const other = await create(a, 'other');

    for (const parentId of [root.id, child.id, grandchild.id]) {
      const res = await call(a, 'POST', `/platform/categories/${root.id}/move`, {
        parentId,
        position: 0,
      });
      expect(res.status).toBe(422);
      expect(asError(res.body).errorCode).toBe('category.error.cycle');
    }
    const unknown = await call(a, 'POST', `/platform/categories/${root.id}/move`, {
      parentId: ulid(),
      position: 0,
    });
    expect(unknown.status).toBe(404);
    expect(asError(unknown.body).errorCode).toBe('category.error.not-found');

    // `other` goes first among the roots; `grandchild` moves up next to `child` at the end.
    const moved = await call(a, 'POST', `/platform/categories/${other.id}/move`, {
      parentId: null,
      position: 0,
    });
    expect(moved.status).toBe(200);
    expect(asCategory(moved.body).sortOrder).toBe(0);
    const up = await call(a, 'POST', `/platform/categories/${grandchild.id}/move`, {
      parentId: root.id,
      position: 99,
    });
    expect(asCategory(up.body)).toMatchObject({ parentId: root.id, sortOrder: 1 });
    expect((await list(a)).map((c) => c.id)).toEqual([other.id, root.id, child.id, grandchild.id]);
  });

  it('two concurrent moves cannot build a cycle together', async () => {
    const a = await admin();
    const x = await create(a, 'x');
    const y = await create(a, 'y');
    const results = await Promise.all([
      call(a, 'POST', `/platform/categories/${x.id}/move`, { parentId: y.id, position: 0 }),
      call(a, 'POST', `/platform/categories/${y.id}/move`, { parentId: x.id, position: 0 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
  });

  it('archives (hidden from the storefront, kept for products) and restores', async () => {
    const a = await admin();
    const parent = await create(a, 'parent');
    const child = await create(a, 'kid', { parentId: parent.id });
    const { vendor, owner } = await makeVendor(t.db);
    await makeProduct(t.db, { vendorId: vendor.id, categoryIds: [child.id] });

    const blocked = await call(a, 'POST', `/platform/categories/${parent.id}/archive`);
    expect(blocked.status).toBe(409);
    expect(asError(blocked.body).errorCode).toBe('category.error.has-active-children');

    const archived = await call(a, 'POST', `/platform/categories/${child.id}/archive`);
    expect(archived.status).toBe(200);
    expect(asCategory(archived.body)).toMatchObject({ productCount: 1 });
    expect(asCategory(archived.body).archivedAt).not.toBeNull();

    // Public catalog: gone from the tree, 404 on detail.
    const tree = await call(null, 'GET', '/categories?locale=en');
    expect(JSON.stringify(tree.body)).not.toContain(child.id);
    expect((await call(null, 'GET', '/categories/kid')).status).toBe(404);

    // A vendor cannot link it to another product.
    const product = await call(owner, 'POST', '/vendor/products', {
      translations: [
        { locale: 'VI', name: 'Áo', slug: `ao-${ulid().toLowerCase()}` },
        { locale: 'EN', name: 'Shirt', slug: `shirt-${ulid().toLowerCase()}` },
      ],
      basePrice: { amount: 0, currency: 'VND' },
      variants: [
        {
          sku: `SKU-${ulid()}`,
          attributes: {},
          price: { amount: 10_000, currency: 'VND' },
          stockOnHand: 1,
        },
      ],
      images: [],
      categoryIds: [child.id],
    });
    expect(product.status).toBe(422);
    expect(asError(product.body).params).toMatchObject({ field: 'categoryIds' });

    // Now the parent can be archived; the child cannot come back before it.
    expect((await call(a, 'POST', `/platform/categories/${parent.id}/archive`)).status).toBe(200);
    const early = await call(a, 'POST', `/platform/categories/${child.id}/restore`);
    expect(early.status).toBe(409);
    expect(asError(early.body).errorCode).toBe('category.error.archived');
    // Nor can a new category be created under an archived parent.
    expect(
      (await call(a, 'POST', '/platform/categories', body('late', { parentId: parent.id }))).status,
    ).toBe(409);
    expect((await call(a, 'POST', `/platform/categories/${parent.id}/restore`)).status).toBe(200);
    const restored = await call(a, 'POST', `/platform/categories/${child.id}/restore`);
    expect(asCategory(restored.body).archivedAt).toBeNull();
    expect((await call(null, 'GET', '/categories/kid')).status).toBe(200);
  });

  it('deletes only an empty category; one with products or children is in use (409)', async () => {
    const a = await admin();
    const parent = await create(a, 'parent');
    const child = await create(a, 'kid', { parentId: parent.id });
    const { vendor } = await makeVendor(t.db);
    await makeProduct(t.db, { vendorId: vendor.id, categoryIds: [child.id] });

    for (const id of [parent.id, child.id]) {
      const res = await call(a, 'DELETE', `/platform/categories/${id}`);
      expect(res.status).toBe(409);
      expect(asError(res.body).errorCode).toBe('category.error.in-use');
    }
    const empty = await create(a, 'empty');
    expect((await call(a, 'DELETE', `/platform/categories/${empty.id}`)).status).toBe(204);
    expect(await t.db.category.findUnique({ where: { id: empty.id } })).toBeNull();
    expect((await call(a, 'DELETE', `/platform/categories/${empty.id}`)).status).toBe(404);
  });

  it('a product linked while the delete runs keeps its link (no silent cascade)', async () => {
    const a = await admin();
    const category = await create(a, 'racy');
    const { vendor } = await makeVendor(t.db);
    const product = await makeProduct(t.db, { vendorId: vendor.id });

    // A vendor save that has linked the category but not committed yet.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let linked: () => void = () => undefined;
    const isLinked = new Promise<void>((resolve) => {
      linked = resolve;
    });
    const save = t.db.$transaction(
      async (tx) => {
        await tx.productCategory.create({
          data: { productId: product.id, categoryId: category.id },
        });
        linked();
        await gate;
      },
      { timeout: 15_000 },
    );
    await isLinked;

    const removal = call(a, 'DELETE', `/platform/categories/${category.id}`);
    // Wait until the delete is blocked on the save's row lock, then let the save commit.
    for (let i = 0; i < 100; i += 1) {
      const [row] = await t.db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if ((row?.n ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    release();
    await save;

    const res = await removal;
    expect(res.status).toBe(409);
    expect(asError(res.body)).toMatchObject({
      errorCode: 'category.error.in-use',
      params: { products: 1, children: 0 },
    });
    expect(await t.db.productCategory.count({ where: { categoryId: category.id } })).toBe(1);
  });

  it('lets staff read but not write; a demoted admin is refused at once; customers 403', async () => {
    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const customer = await makeUser(t.db);
    await makeCategory(t.db);
    expect((await call(staff, 'GET', '/platform/categories')).status).toBe(200);
    expect((await call(staff, 'POST', '/platform/categories', body('nope'))).status).toBe(403);
    expect((await call(customer, 'GET', '/platform/categories')).status).toBe(403);

    const a = await admin();
    const token = await t.authHeader(a);
    await t.db.userRole.deleteMany({ where: { userId: a.id } });
    const stale = await t.app.inject({
      method: 'POST',
      url: '/v1/platform/categories',
      headers: { ...token, 'idempotency-key': ulid() },
      payload: body('stale'),
    });
    expect(stale.statusCode).toBe(403);
    expect(await t.db.category.count()).toBe(1);
  });

  describe('PUT /platform/vendors/:id/commission', () => {
    it('sets and clears the override; checkout uses it for new orders', async () => {
      await makePlatformSettings(t.db, { commissionBps: 1000 });
      const a = await admin();
      const { vendor } = await makeVendor(t.db);
      const set = await call(a, 'PUT', `/platform/vendors/${vendor.id}/commission`, {
        commissionBpsOverride: 250,
      });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ id: vendor.id, commissionBpsOverride: 250 });

      // Checkout: 2 × 100 000 at 2.5% = 5 000 commission.
      const product = await makeProduct(t.db, { vendorId: vendor.id, price: 100_000 });
      const method = await makeShippingMethod(t.db, { vendorId: vendor.id });
      const customer = await makeUser(t.db);
      const address = await makeAddress(t.db, { userId: customer.id });
      const variant = product.variants[0];
      if (!variant) throw new Error('no variant');
      const order = await call(customer, 'POST', '/orders/checkout', {
        items: [{ variantId: variant.id, quantity: 2 }],
        addressId: address.id,
        shippingMethodIds: [method.id],
        provider: 'VNPAY',
      });
      expect(order.status).toBe(201);
      const subOrder = await t.db.subOrder.findFirstOrThrow({ where: { vendorId: vendor.id } });
      expect(subOrder.commissionAmount).toBe(5_000n);

      const cleared = await call(a, 'PUT', `/platform/vendors/${vendor.id}/commission`, {
        commissionBpsOverride: null,
      });
      expect(cleared.body).toMatchObject({ commissionBpsOverride: null });
    });

    it('validates the range, is admin only, refuses self-moderation and unknown vendors', async () => {
      const a = await admin();
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const { vendor } = await makeVendor(t.db);
      const url = `/platform/vendors/${vendor.id}/commission`;
      expect((await call(a, 'PUT', url, { commissionBpsOverride: 10_001 })).status).toBe(422);
      expect((await call(staff, 'PUT', url, { commissionBpsOverride: 100 })).status).toBe(403);
      expect(
        (
          await call(a, 'PUT', `/platform/vendors/${ulid()}/commission`, {
            commissionBpsOverride: 1,
          })
        ).status,
      ).toBe(404);

      const { vendor: own } = await makeVendor(t.db, { ownerId: a.id });
      const self = await call(a, 'PUT', `/platform/vendors/${own.id}/commission`, {
        commissionBpsOverride: 0,
      });
      expect(self.status).toBe(403);
      expect(asError(self.body).params).toEqual({ reason: 'self-moderation' });
    });
  });
});
