import { Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  SEASONAL_EVENT_IDS,
  SeasonalEventPublicListSchema,
  SeasonalEventSettingListSchema,
  SeasonalEventSettingSchema,
  type CatalogLocale,
  type SeasonalEventId,
  type SeasonalEventPublicList,
  type SeasonalEventSetting,
  type SeasonalEventSettingList,
  type SeasonalEventSettingUpdate,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { pickTranslation } from '../catalog/locale';
import { assertPlatformAdmin } from '../platform/platform-admin-guard';
import { PrismaService } from '../prisma/prisma.service';

type SettingRow = Prisma.SeasonalEventSettingGetPayload<object>;
type Db = Pick<Prisma.TransactionClient, 'category'>;

/**
 * Admin-managed seasonal events (decision H8). The calendar itself is code (`@repo/core`
 * SEASONAL_EVENT_IDS); a `seasonal_event_settings` row only overrides an event's defaults, which
 * are "enabled, no featured categories". `category_ids` has no FK, so every read drops ids whose
 * category is gone. Rows of an id that left the calendar are ignored.
 */
@Injectable()
export class SeasonalEventsService {
  private readonly logger = new Logger(SeasonalEventsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * `GET /v1/seasonal-events` — every enabled event with its featured categories in `locale`
   * (categories that were deleted, or have no translation to show, are left out).
   */
  async listPublic(locale: CatalogLocale): Promise<SeasonalEventPublicList> {
    const rows = await this.rowsByEventId();
    const featured = [...rows.values()].filter((r) => r.isEnabled).flatMap((r) => r.categoryIds);
    const categories =
      featured.length === 0
        ? []
        : await this.prisma.client.category.findMany({
            // Archived categories (T11.3) are not public: dropped like deleted ones.
            where: { id: { in: [...new Set(featured)] }, archivedAt: null },
            include: { translations: true },
          });
    const resolved = new Map<string, { id: string; name: string; slug: string }>();
    for (const category of categories) {
      const tr = pickTranslation(category.translations, locale);
      if (tr) resolved.set(category.id, { id: category.id, name: tr.name, slug: tr.slug });
    }
    return SeasonalEventPublicListSchema.parse({
      items: SEASONAL_EVENT_IDS.flatMap((eventId) => {
        const row = rows.get(eventId);
        if (row && !row.isEnabled) return [];
        const ids = row?.categoryIds ?? [];
        return [{ eventId, categories: ids.flatMap((id) => resolved.get(id) ?? []) }];
      }),
    });
  }

  /** `GET /v1/platform/seasonal-events` — every calendar event, stored setting or defaults. */
  async list(): Promise<SeasonalEventSettingList> {
    const rows = await this.rowsByEventId();
    const existing = await existingCategoryIds(
      this.prisma.client,
      [...rows.values()].flatMap((r) => r.categoryIds),
    );
    return SeasonalEventSettingListSchema.parse({
      items: SEASONAL_EVENT_IDS.map((eventId) => toSetting(eventId, rows.get(eventId), existing)),
    });
  }

  /** `GET /v1/platform/seasonal-events/:eventId`. */
  async get(eventId: SeasonalEventId): Promise<SeasonalEventSetting> {
    const row = await this.prisma.client.seasonalEventSetting.findUnique({ where: { eventId } });
    const existing = await existingCategoryIds(this.prisma.client, row?.categoryIds ?? []);
    return toSetting(eventId, row ?? undefined, existing);
  }

  /**
   * `PUT /v1/platform/seasonal-events/:eventId` — replaces the event's setting. Every category
   * must exist (422 otherwise); the admin role is re-read in the same transaction because the
   * token may be stale.
   */
  async update(
    adminId: string,
    eventId: SeasonalEventId,
    body: SeasonalEventSettingUpdate,
  ): Promise<SeasonalEventSetting> {
    const data = { isEnabled: body.isEnabled, categoryIds: [...body.categoryIds] };
    const row = await this.prisma.client.$transaction(async (tx) => {
      await assertPlatformAdmin(tx, adminId);
      const existing = await existingCategoryIds(tx, data.categoryIds);
      if (existing.size !== data.categoryIds.length) {
        throw new DomainError('common.error.validation-failed', {
          field: 'categoryIds',
          reason: 'unknown-category',
        });
      }
      return tx.seasonalEventSetting.upsert({
        where: { eventId },
        create: { eventId, ...data },
        update: data,
      });
    });
    this.logger.log(
      { adminId, eventId, isEnabled: row.isEnabled, categories: row.categoryIds.length },
      'seasonal event setting updated',
    );
    return toSetting(eventId, row, new Set(row.categoryIds));
  }

  private async rowsByEventId(): Promise<Map<string, SettingRow>> {
    const rows = await this.prisma.client.seasonalEventSetting.findMany();
    return new Map(rows.map((row) => [row.eventId, row]));
  }
}

/** Which of `ids` are categories that still exist. */
async function existingCategoryIds(db: Db, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await db.category.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true },
  });
  return new Set(found.map((c) => c.id));
}

function toSetting(
  eventId: SeasonalEventId,
  row: SettingRow | undefined,
  existing: ReadonlySet<string>,
): SeasonalEventSetting {
  return SeasonalEventSettingSchema.parse({
    eventId,
    isEnabled: row?.isEnabled ?? true,
    categoryIds: (row?.categoryIds ?? []).filter((id) => existing.has(id)),
    updatedAt: row ? row.updatedAt.toISOString() : null,
  });
}
