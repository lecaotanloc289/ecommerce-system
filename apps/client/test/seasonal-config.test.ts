import { describe, expect, it } from 'vitest';
import {
  SEASONAL_EVENT_IDS,
  SeasonalEventPublicListSchema,
  type ProductSummary,
  type SeasonalEventCategory,
  type SeasonalEventId,
} from '@repo/core';
import {
  activeSeasonalEvent,
  DEFAULT_SEASONAL_CONFIG,
  enabledSeasonalEvents,
  previewSeasonalEvent,
  seasonalCategories,
  toSeasonalConfig,
} from '../src/lib/seasonal-config';
import { loadSeasonalPicks, type SeasonalProductLoader } from '../src/lib/seasonal-picks';
import { SEASONAL_VISUALS } from '../src/lib/seasonal-themes';

const ulid = (n: number): string => `01JDZZ${String(n).padStart(20, '0')}`;

/** A config as the API returns it: the listed events are on, every other event is off. */
function configOf(events: Partial<Record<SeasonalEventId, { name: string; slug: string }[]>>) {
  return toSeasonalConfig(
    SeasonalEventPublicListSchema.parse({
      items: Object.entries(events).map(([eventId, categories]) => ({
        eventId,
        categories: categories.map((c, i) => ({ id: ulid(i + 1), ...c })),
      })),
    }),
  );
}

/** Every calendar event on, except `off`. */
function allExcept(...off: SeasonalEventId[]) {
  return configOf(
    Object.fromEntries(SEASONAL_EVENT_IDS.filter((id) => !off.includes(id)).map((id) => [id, []])),
  );
}

const christmasEve = { year: 2026, month: 12, day: 24 };
// 2026-11-26 is inside Black Friday's window (27 Nov 2026) and no other event's.
const blackFridayWeek = { year: 2026, month: 11, day: 26 };
const quietDay = { year: 2026, month: 7, day: 10 };

describe('seasonal config', () => {
  it('default config runs every calendar event with nothing featured', () => {
    expect([...DEFAULT_SEASONAL_CONFIG.keys()]).toEqual([...SEASONAL_EVENT_IDS]);
    expect(enabledSeasonalEvents(DEFAULT_SEASONAL_CONFIG)).toHaveLength(SEASONAL_EVENT_IDS.length);
    expect(seasonalCategories(DEFAULT_SEASONAL_CONFIG, 'christmas')).toEqual([]);
    expect(activeSeasonalEvent(christmasEve, DEFAULT_SEASONAL_CONFIG)?.id).toBe('christmas');
    expect(activeSeasonalEvent(quietDay, DEFAULT_SEASONAL_CONFIG)).toBeNull();
  });

  it('an event the platform switched off is not themed', () => {
    expect(activeSeasonalEvent(christmasEve, allExcept('christmas'))).toBeNull();
    expect(activeSeasonalEvent(blackFridayWeek, allExcept('black-friday'))).toBeNull();
    expect(activeSeasonalEvent(blackFridayWeek, allExcept('christmas'))?.id).toBe('black-friday');
    // An empty list = everything off.
    expect(activeSeasonalEvent(christmasEve, configOf({}))).toBeNull();
  });

  it('a lower-priority event takes over when the winner of an overlap is switched off', () => {
    // 12 Feb 2027 is both the last day of the Lunar New Year window (Tết = 6 Feb 2027, on to
    // mùng 7) and inside the Valentine's Day run-up.
    const day = { year: 2027, month: 2, day: 12 };
    expect(activeSeasonalEvent(day, DEFAULT_SEASONAL_CONFIG)?.id).toBe('lunar-new-year');
    expect(activeSeasonalEvent(day, allExcept('lunar-new-year'))?.id).toBe('valentines-day');
  });

  it('keeps the featured categories of each event in the API order', () => {
    const config = configOf({
      christmas: [
        { name: 'Gifts', slug: 'gifts' },
        { name: 'Decor', slug: 'decor' },
      ],
      halloween: [],
    });
    expect(seasonalCategories(config, 'christmas').map((c) => c.slug)).toEqual(['gifts', 'decor']);
    expect(seasonalCategories(config, 'halloween')).toEqual([]);
    expect(seasonalCategories(config, 'mid-autumn')).toEqual([]);
    expect(seasonalCategories(null, 'christmas')).toEqual([]);
    // Stable identity for "nothing featured" (React effect dependency).
    expect(seasonalCategories(null, 'christmas')).toBe(seasonalCategories(config, 'mid-autumn'));
  });

  it('previews the current-or-next occurrence, never a switched-off event', () => {
    const upcoming = previewSeasonalEvent('christmas', quietDay, DEFAULT_SEASONAL_CONFIG);
    expect(upcoming?.date).toEqual({ year: 2026, month: 12, day: 25 });
    expect(upcoming?.daysUntil).toBeGreaterThan(0);
    const next = previewSeasonalEvent('new-year', quietDay, DEFAULT_SEASONAL_CONFIG);
    expect(next?.date).toEqual({ year: 2027, month: 1, day: 1 });
    expect(previewSeasonalEvent('christmas', quietDay, allExcept('christmas'))).toBeNull();
  });

  it('every event still has a visual, and visuals no longer carry categories', () => {
    for (const id of SEASONAL_EVENT_IDS) {
      expect(Object.keys(SEASONAL_VISUALS[id]).sort()).toEqual(['accent', 'motifs']);
    }
  });
});

describe('loadSeasonalPicks', () => {
  const product = (n: number) => ({ id: ulid(n) }) as ProductSummary;
  const category = (slug: string, n: number): SeasonalEventCategory =>
    ({ id: ulid(n), name: slug, slug }) as SeasonalEventCategory;

  function loaderOf(byCategory: Record<string, ProductSummary[]>, topRated: ProductSummary[]) {
    const calls: Parameters<SeasonalProductLoader>[0][] = [];
    const load: SeasonalProductLoader = (query) => {
      calls.push(query);
      if (query.categorySlug === 'broken') return Promise.reject(new Error('boom'));
      if (query.categorySlug !== undefined) {
        return Promise.resolve(byCategory[query.categorySlug] ?? []);
      }
      return Promise.resolve(topRated);
    };
    return { load, calls };
  }

  it('takes products from the featured categories in order, without duplicates', async () => {
    const { load, calls } = loaderOf(
      { gifts: [product(1), product(2)], decor: [product(2), product(3), product(4), product(5)] },
      [product(9)],
    );
    const picks = await loadSeasonalPicks([category('gifts', 1), category('decor', 2)], load, 4);
    expect(picks.source).toBe('featured');
    expect(picks.items.map((p) => p.id)).toEqual([ulid(1), ulid(2), ulid(3), ulid(4)]);
    expect(picks.href).toBe('/categories/gifts');
    expect(calls).toEqual([
      { categorySlug: 'gifts', limit: 4 },
      { categorySlug: 'decor', limit: 4 },
    ]);
  });

  it('"view all" opens the first category that has products; a failing category counts as empty', async () => {
    const { load } = loaderOf({ empty: [], decor: [product(3)] }, [product(9)]);
    const picks = await loadSeasonalPicks(
      [category('broken', 1), category('empty', 2), category('decor', 3)],
      load,
      4,
    );
    expect(picks).toMatchObject({ source: 'featured', href: '/categories/decor' });
    expect(picks.items.map((p) => p.id)).toEqual([ulid(3)]);
  });

  it('falls back to top-rated products when nothing is featured', async () => {
    const { load, calls } = loaderOf({}, [product(7), product(8)]);
    const picks = await loadSeasonalPicks([], load, 4);
    expect(picks).toMatchObject({ source: 'top-rated', href: '/search?sort=rating' });
    expect(picks.items.map((p) => p.id)).toEqual([ulid(7), ulid(8)]);
    expect(calls).toEqual([{ sort: 'rating', limit: 4 }]);
  });

  it('falls back to top-rated products when the featured categories are empty', async () => {
    const { load } = loaderOf({ gifts: [] }, [product(7)]);
    const picks = await loadSeasonalPicks([category('gifts', 1)], load, 4);
    expect(picks.source).toBe('top-rated');
    expect(picks.items.map((p) => p.id)).toEqual([ulid(7)]);
  });

  it('is empty (section hidden) only when the catalog has nothing or the API is down', async () => {
    const empty = await loadSeasonalPicks([], loaderOf({}, []).load, 4);
    expect(empty.items).toEqual([]);
    const down = await loadSeasonalPicks(
      [category('gifts', 1)],
      () => Promise.reject(new Error('offline')),
      4,
    );
    expect(down).toMatchObject({ source: 'top-rated', items: [] });
  });
});
