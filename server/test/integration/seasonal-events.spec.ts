import { SEASONAL_EVENT_IDS } from '@repo/core';
import { ulid } from 'ulid';
import { type TestApp, createTestApp, makeCategory, makeUser, makeVendor } from '../support';

interface PublicEvent {
  eventId: string;
  categories: { id: string; name: string; slug: string }[];
}
interface Setting {
  eventId: string;
  isEnabled: boolean;
  categoryIds: string[];
  updatedAt: string | null;
}
interface ErrorBody {
  errorCode: string;
  params?: Record<string, unknown>;
}

type User = Parameters<TestApp['authHeader']>[0];

describe('seasonal events API (Testcontainers)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  async function call(
    user: User | null,
    method: 'GET' | 'PUT',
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
    return { status: res.statusCode, body };
  }
  const publicEvents = async (locale?: string) => {
    const res = await call(null, 'GET', `/seasonal-events${locale ? `?locale=${locale}` : ''}`);
    expect(res.status).toBe(200);
    return (res.body as { items: PublicEvent[] }).items;
  };
  const asSetting = (v: unknown) => v as Setting;
  const asError = (v: unknown) => v as ErrorBody;
  const admin = () => makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });

  /** A category whose vi and en slugs differ (the factory gives both locales the same slug). */
  async function makeLocalisedCategory(vi: string, en: string) {
    const suffix = ulid().toLowerCase();
    return t.db.category.create({
      data: {
        id: ulid(),
        translations: {
          create: [
            { id: ulid(), locale: 'VI', name: vi, slug: `vi-${suffix}` },
            { id: ulid(), locale: 'EN', name: en, slug: `en-${suffix}` },
          ],
        },
      },
      include: { translations: true },
    });
  }

  describe('GET /seasonal-events (public)', () => {
    it('lists every calendar event, enabled with no categories, when nothing is configured', async () => {
      const items = await publicEvents();
      expect(items.map((e) => e.eventId)).toEqual([...SEASONAL_EVENT_IDS]);
      expect(items.every((e) => e.categories.length === 0)).toBe(true);
    });

    it('drops a disabled event and brings it back when re-enabled', async () => {
      const a = await admin();
      const off = await call(a, 'PUT', '/platform/seasonal-events/halloween', {
        isEnabled: false,
        categoryIds: [],
      });
      expect(off.status).toBe(200);
      const hidden = await publicEvents();
      expect(hidden.map((e) => e.eventId)).not.toContain('halloween');
      expect(hidden).toHaveLength(SEASONAL_EVENT_IDS.length - 1);

      await call(a, 'PUT', '/platform/seasonal-events/halloween', {
        isEnabled: true,
        categoryIds: [],
      });
      expect((await publicEvents()).map((e) => e.eventId)).toContain('halloween');
    });

    it('returns the featured categories in the admin order with the slug of the locale', async () => {
      const a = await admin();
      const gifts = await makeLocalisedCategory('Quà tặng', 'Gifts');
      const decor = await makeLocalisedCategory('Trang trí', 'Decor');
      const res = await call(a, 'PUT', '/platform/seasonal-events/christmas', {
        isEnabled: true,
        categoryIds: [decor.id, gifts.id],
      });
      expect(res.status).toBe(200);

      const slugOf = (c: typeof gifts, locale: 'VI' | 'EN') =>
        c.translations.find((tr) => tr.locale === locale)?.slug;
      const vi = (await publicEvents()).find((e) => e.eventId === 'christmas');
      expect(vi?.categories).toEqual([
        { id: decor.id, name: 'Trang trí', slug: slugOf(decor, 'VI') },
        { id: gifts.id, name: 'Quà tặng', slug: slugOf(gifts, 'VI') },
      ]);
      const en = (await publicEvents('en')).find((e) => e.eventId === 'christmas');
      expect(en?.categories).toEqual([
        { id: decor.id, name: 'Decor', slug: slugOf(decor, 'EN') },
        { id: gifts.id, name: 'Gifts', slug: slugOf(gifts, 'EN') },
      ]);
      // Other events are untouched.
      expect((await publicEvents()).find((e) => e.eventId === 'halloween')?.categories).toEqual([]);
    });

    it('leaves out categories that were deleted or cannot be shown', async () => {
      const a = await admin();
      const kept = await makeCategory(t.db, { name: 'Kept' });
      const gone = await makeCategory(t.db, { name: 'Gone' });
      const untranslated = await t.db.category.create({ data: { id: ulid() } });
      await call(a, 'PUT', '/platform/seasonal-events/mid-autumn', {
        isEnabled: true,
        categoryIds: [gone.id, untranslated.id, kept.id],
      });
      await t.db.category.delete({ where: { id: gone.id } });

      const event = (await publicEvents()).find((e) => e.eventId === 'mid-autumn');
      expect(event?.categories.map((c) => c.id)).toEqual([kept.id]);
      // The console no longer offers the deleted id either, so saving the form again cannot 422.
      const setting = asSetting(
        (await call(a, 'GET', '/platform/seasonal-events/mid-autumn')).body,
      );
      expect(setting.categoryIds).toEqual([untranslated.id, kept.id]);
    });

    it('lets browsers reuse a successful list for five minutes, never an error', async () => {
      const ok = await t.app.inject({ method: 'GET', url: '/v1/seasonal-events?locale=en' });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['cache-control']).toBe('public, max-age=300');

      const invalid = await t.app.inject({ method: 'GET', url: '/v1/seasonal-events?locale=fr' });
      expect(invalid.statusCode).toBe(422);
      expect(invalid.headers['cache-control']).toBeUndefined();
    });

    it('rejects an unknown locale and ignores stored rows of ids that left the calendar', async () => {
      expect((await call(null, 'GET', '/seasonal-events?locale=fr')).status).toBe(422);
      await t.db.seasonalEventSetting.create({ data: { eventId: 'retired-event' } });
      expect(await publicEvents()).toHaveLength(SEASONAL_EVENT_IDS.length);
    });
  });

  describe('platform console', () => {
    it('is PLATFORM_ADMIN only: 401 anonymous, 403 customer / vendor / platform staff', async () => {
      const customer = await makeUser(t.db);
      const { owner } = await makeVendor(t.db);
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const body = { isEnabled: false, categoryIds: [] };
      const endpoints: ['GET' | 'PUT', string, object?][] = [
        ['GET', '/platform/seasonal-events'],
        ['GET', '/platform/seasonal-events/christmas'],
        ['PUT', '/platform/seasonal-events/christmas', body],
      ];
      for (const [method, url, payload] of endpoints) {
        expect((await call(null, method, url, payload)).status).toBe(401);
        for (const who of [customer, owner, staff]) {
          expect({ url, status: (await call(who, method, url, payload)).status }).toEqual({
            url,
            status: 403,
          });
        }
      }
      expect(await t.db.seasonalEventSetting.count()).toBe(0);
    });

    it('lists every event with defaults, then the stored setting', async () => {
      const a = await admin();
      const category = await makeCategory(t.db);
      const before = await call(a, 'GET', '/platform/seasonal-events');
      expect(before.status).toBe(200);
      const defaults = (before.body as { items: Setting[] }).items;
      expect(defaults.map((s) => s.eventId)).toEqual([...SEASONAL_EVENT_IDS]);
      expect(defaults.every((s) => s.isEnabled && s.updatedAt === null)).toBe(true);

      const put = await call(a, 'PUT', '/platform/seasonal-events/black-friday', {
        isEnabled: false,
        categoryIds: [category.id],
      });
      expect(put.status).toBe(200);
      expect(asSetting(put.body)).toMatchObject({
        eventId: 'black-friday',
        isEnabled: false,
        categoryIds: [category.id],
      });
      expect(asSetting(put.body).updatedAt).not.toBeNull();

      const one = await call(a, 'GET', '/platform/seasonal-events/black-friday');
      expect(asSetting(one.body)).toEqual(asSetting(put.body));
      const after = (await call(a, 'GET', '/platform/seasonal-events')).body as {
        items: Setting[];
      };
      expect(after.items.find((s) => s.eventId === 'black-friday')).toEqual(asSetting(put.body));
      expect(after.items.filter((s) => s.updatedAt !== null)).toHaveLength(1);
    });

    it('PUT replaces the whole setting (categories are not merged)', async () => {
      const a = await admin();
      const first = await makeCategory(t.db);
      const second = await makeCategory(t.db);
      await call(a, 'PUT', '/platform/seasonal-events/christmas', {
        isEnabled: true,
        categoryIds: [first.id, second.id],
      });
      const replaced = await call(a, 'PUT', '/platform/seasonal-events/christmas', {
        isEnabled: true,
        categoryIds: [second.id],
      });
      expect(asSetting(replaced.body).categoryIds).toEqual([second.id]);
      expect(await t.db.seasonalEventSetting.count()).toBe(1);
    });

    it('concurrent first saves of the same event all succeed and leave one row', async () => {
      const a = await admin();
      const results = await Promise.all(
        [true, false, true, false, true, false].map((isEnabled) =>
          call(a, 'PUT', '/platform/seasonal-events/vu-lan', { isEnabled, categoryIds: [] }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(await t.db.seasonalEventSetting.count()).toBe(1);
    });

    it('422 for an event id outside the calendar, on read and write', async () => {
      const a = await admin();
      const get = await call(a, 'GET', '/platform/seasonal-events/easter');
      expect(get.status).toBe(422);
      const put = await call(a, 'PUT', '/platform/seasonal-events/easter', {
        isEnabled: true,
        categoryIds: [],
      });
      expect(put.status).toBe(422);
      expect(await t.db.seasonalEventSetting.count()).toBe(0);
    });

    it('422 for a category that does not exist, a duplicate, a malformed or a partial body', async () => {
      const a = await admin();
      const category = await makeCategory(t.db);
      const unknown = await call(a, 'PUT', '/platform/seasonal-events/christmas', {
        isEnabled: true,
        categoryIds: [category.id, ulid()],
      });
      expect(unknown.status).toBe(422);
      expect(asError(unknown.body)).toMatchObject({
        errorCode: 'common.error.validation-failed',
        params: { field: 'categoryIds', reason: 'unknown-category' },
      });
      for (const payload of [
        { isEnabled: true, categoryIds: [category.id, category.id] },
        { isEnabled: true, categoryIds: ['apparel'] },
        { isEnabled: true },
        { categoryIds: [] },
      ]) {
        const res = await call(a, 'PUT', '/platform/seasonal-events/christmas', payload);
        expect({ payload, status: res.status }).toEqual({ payload, status: 422 });
      }
      expect(await t.db.seasonalEventSetting.count()).toBe(0);
    });

    it('replays the first response for a repeated Idempotency-Key and requires the header', async () => {
      const a = await admin();
      const key = ulid();
      const body = { isEnabled: false, categoryIds: [] };
      const first = await call(a, 'PUT', '/platform/seasonal-events/tet-check', body, key);
      expect(first.status).toBe(422); // not a calendar id — nothing stored, nothing cached

      const ok = await call(a, 'PUT', '/platform/seasonal-events/lunar-new-year', body, key);
      expect(ok.status).toBe(200);
      await t.db.seasonalEventSetting.update({
        where: { eventId: 'lunar-new-year' },
        data: { isEnabled: true },
      });
      const replay = await call(a, 'PUT', '/platform/seasonal-events/lunar-new-year', body, key);
      expect(replay.status).toBe(200);
      expect(asSetting(replay.body)).toEqual(asSetting(ok.body));
      // The replay did not run the handler again: the row keeps the value written in between.
      const row = await t.db.seasonalEventSetting.findUniqueOrThrow({
        where: { eventId: 'lunar-new-year' },
      });
      expect(row.isEnabled).toBe(true);

      const noKey = await t.app.inject({
        method: 'PUT',
        url: '/v1/platform/seasonal-events/lunar-new-year',
        headers: await t.authHeader(a),
        payload: body,
      });
      expect(noKey.statusCode).toBeGreaterThanOrEqual(400);
      expect(noKey.statusCode).toBeLessThan(500);
    });

    it('refuses a just-demoted admin whose token still carries the role', async () => {
      const a = await admin();
      const headers = { ...(await t.authHeader(a)), 'idempotency-key': ulid() };
      await t.db.userRole.deleteMany({ where: { userId: a.id, role: 'PLATFORM_ADMIN' } });
      const res = await t.app.inject({
        method: 'PUT',
        url: '/v1/platform/seasonal-events/christmas',
        headers,
        payload: { isEnabled: false, categoryIds: [] },
      });
      expect(res.statusCode).toBe(403);
      expect(await t.db.seasonalEventSetting.count()).toBe(0);
    });
  });
});
