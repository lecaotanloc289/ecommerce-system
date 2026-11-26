import { describe, expect, it } from 'vitest';
import {
  SEASONAL_EVENT_MAX_CATEGORIES,
  SeasonalEventParamsSchema,
  SeasonalEventPublicListSchema,
  SeasonalEventSettingSchema,
  SeasonalEventSettingUpdateSchema,
} from '../src';
import { ulid } from './fixtures';

describe('seasonal event schemas', () => {
  it('accepts a setting update and keeps the category order', () => {
    const body = SeasonalEventSettingUpdateSchema.parse({
      isEnabled: false,
      categoryIds: [ulid(2), ulid(1)],
    });
    expect(body).toEqual({ isEnabled: false, categoryIds: [ulid(2), ulid(1)] });
    expect(SeasonalEventSettingUpdateSchema.parse({ isEnabled: true, categoryIds: [] })).toEqual({
      isEnabled: true,
      categoryIds: [],
    });
  });

  it('rejects a partial body, bad ids, duplicates and too many categories', () => {
    const bad = (input: unknown) => SeasonalEventSettingUpdateSchema.safeParse(input).success;
    expect(bad({ isEnabled: true })).toBe(false);
    expect(bad({ categoryIds: [] })).toBe(false);
    expect(bad({ isEnabled: 'yes', categoryIds: [] })).toBe(false);
    expect(bad({ isEnabled: true, categoryIds: ['apparel'] })).toBe(false);
    expect(bad({ isEnabled: true, categoryIds: [ulid(1), ulid(1)] })).toBe(false);
    const many = Array.from({ length: SEASONAL_EVENT_MAX_CATEGORIES + 1 }, (_, i) => ulid(i + 1));
    expect(bad({ isEnabled: true, categoryIds: many })).toBe(false);
    expect(bad({ isEnabled: true, categoryIds: many.slice(1) })).toBe(true);
  });

  it('only knows event ids of the calendar', () => {
    expect(SeasonalEventParamsSchema.parse({ eventId: 'mid-autumn' }).eventId).toBe('mid-autumn');
    expect(SeasonalEventParamsSchema.safeParse({ eventId: 'easter' }).success).toBe(false);
  });

  it('parses the public list and the console setting (null updatedAt = defaults)', () => {
    const list = SeasonalEventPublicListSchema.parse({
      items: [
        { eventId: 'christmas', categories: [{ id: ulid(1), name: 'Quà tặng', slug: 'qua-tang' }] },
        { eventId: 'halloween', categories: [] },
      ],
    });
    expect(list.items.map((e) => e.eventId)).toEqual(['christmas', 'halloween']);
    expect(
      SeasonalEventSettingSchema.parse({
        eventId: 'christmas',
        isEnabled: true,
        categoryIds: [],
        updatedAt: null,
      }).updatedAt,
    ).toBeNull();
    expect(
      SeasonalEventPublicListSchema.safeParse({ items: [{ eventId: 'easter', categories: [] }] })
        .success,
    ).toBe(false);
  });
});
