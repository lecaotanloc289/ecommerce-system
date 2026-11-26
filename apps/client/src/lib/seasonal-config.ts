import {
  daysBetween,
  getActiveSeasonalEvent,
  getSeasonalOccurrence,
  SEASONAL_EVENT_IDS,
  SEASONAL_EVENTS,
  type ActiveSeasonalEvent,
  type CalendarDate,
  type SeasonalEventCategory,
  type SeasonalEventDefinition,
  type SeasonalEventId,
  type SeasonalEventPublicList,
} from '@repo/core';

/**
 * What the platform configured for the seasonal calendar (`GET /v1/seasonal-events`): the events
 * that are switched on, each with the categories its picks come from (admin order, slugs of the
 * current locale). An event that is not a key is switched off — it is never themed, previewed or
 * listed.
 */
export type SeasonalConfig = ReadonlyMap<SeasonalEventId, readonly SeasonalEventCategory[]>;

/**
 * The calendar with no admin setting: every event on, nothing featured. Also what the storefront
 * falls back to when the config cannot be loaded — a decorated page beats a broken one.
 */
export const DEFAULT_SEASONAL_CONFIG: SeasonalConfig = new Map(
  SEASONAL_EVENT_IDS.map((id) => [id, []]),
);

export function toSeasonalConfig(list: SeasonalEventPublicList): SeasonalConfig {
  return new Map(list.items.map((event) => [event.eventId, event.categories]));
}

/** Calendar definitions of the events that are switched on. */
export function enabledSeasonalEvents(config: SeasonalConfig): SeasonalEventDefinition[] {
  return SEASONAL_EVENTS.filter((event) => config.has(event.id));
}

/**
 * The event to theme for on `today`. A switched-off event never wins, so a lower-priority event
 * whose window overlaps it takes over.
 */
export function activeSeasonalEvent(
  today: CalendarDate,
  config: SeasonalConfig,
): ActiveSeasonalEvent | null {
  return getActiveSeasonalEvent(today, enabledSeasonalEvents(config));
}

/**
 * The current-or-next occurrence of a previewed event (a past event previews next year's dates);
 * null when the event is switched off.
 */
export function previewSeasonalEvent(
  id: SeasonalEventId,
  today: CalendarDate,
  config: SeasonalConfig,
): ActiveSeasonalEvent | null {
  const def = enabledSeasonalEvents(config).find((event) => event.id === id);
  if (!def) return null;
  let occurrence = getSeasonalOccurrence(def, today.year);
  if (daysBetween(today, occurrence.end) < 0) {
    occurrence = getSeasonalOccurrence(def, today.year + 1);
  }
  return { ...occurrence, daysUntil: daysBetween(today, occurrence.date) };
}

// One shared empty list, so "nothing featured" is a stable value for React effect deps.
const NO_CATEGORIES: readonly SeasonalEventCategory[] = [];

/** Featured categories of an event; none for an event that is off or has nothing configured. */
export function seasonalCategories(
  config: SeasonalConfig | null,
  id: SeasonalEventId,
): readonly SeasonalEventCategory[] {
  return config?.get(id) ?? NO_CATEGORIES;
}
