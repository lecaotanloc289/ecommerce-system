import { z } from 'zod';
import { SeasonalEventIdSchema } from '../calendar';
import { CategoryIdSchema } from '../ids';
import { SlugSchema } from './common';
import { IsoDateTimeSchema } from './datetime';

/**
 * Admin-managed seasonal events (decision H8). WHEN an event runs stays in `calendar/`; this is
 * what the platform can tune per event: on/off and the categories its storefront picks come from.
 * An event nobody configured is enabled with no featured categories.
 */

/** Most categories one event may feature (the storefront shows a handful of picks). */
export const SEASONAL_EVENT_MAX_CATEGORIES = 8;

/** A featured category resolved to the requested locale. */
export const SeasonalEventCategorySchema = z.object({
  id: CategoryIdSchema,
  name: z.string().min(1),
  slug: SlugSchema,
});
export type SeasonalEventCategory = z.infer<typeof SeasonalEventCategorySchema>;

/** One enabled event as the storefront sees it; `categories` keeps the admin's order. */
export const SeasonalEventPublicSchema = z.object({
  eventId: SeasonalEventIdSchema,
  categories: z.array(SeasonalEventCategorySchema),
});
export type SeasonalEventPublic = z.infer<typeof SeasonalEventPublicSchema>;

/** `GET /v1/seasonal-events` — every ENABLED event; an event that is absent is switched off. */
export const SeasonalEventPublicListSchema = z.object({
  items: z.array(SeasonalEventPublicSchema),
});
export type SeasonalEventPublicList = z.infer<typeof SeasonalEventPublicListSchema>;

/**
 * One event's setting for the platform console. `updatedAt` is null while the event still runs
 * on its defaults (no stored row).
 */
export const SeasonalEventSettingSchema = z.object({
  eventId: SeasonalEventIdSchema,
  isEnabled: z.boolean(),
  categoryIds: z.array(CategoryIdSchema),
  updatedAt: IsoDateTimeSchema.nullable(),
});
export type SeasonalEventSetting = z.infer<typeof SeasonalEventSettingSchema>;

/** `GET /v1/platform/seasonal-events` — every event of the calendar, in calendar-definition order. */
export const SeasonalEventSettingListSchema = z.object({
  items: z.array(SeasonalEventSettingSchema),
});
export type SeasonalEventSettingList = z.infer<typeof SeasonalEventSettingListSchema>;

/** Path of the per-event platform routes. */
export const SeasonalEventParamsSchema = z.object({ eventId: SeasonalEventIdSchema });
export type SeasonalEventParams = z.infer<typeof SeasonalEventParamsSchema>;

/** Body of `PUT /v1/platform/seasonal-events/:eventId` — the whole setting (replace, not merge). */
export const SeasonalEventSettingUpdateSchema = z.object({
  isEnabled: z.boolean(),
  categoryIds: z
    .array(CategoryIdSchema)
    .max(SEASONAL_EVENT_MAX_CATEGORIES)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate category'),
});
export type SeasonalEventSettingUpdate = z.infer<typeof SeasonalEventSettingUpdateSchema>;
