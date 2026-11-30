import { Injectable, Logger } from '@nestjs/common';
import {
  type CategoryLocaleText,
  DomainError,
  type PlatformCategory,
  type PlatformCategoryCreate,
  type PlatformCategoryList,
  PlatformCategoryListSchema,
  type PlatformCategoryMove,
  PlatformCategorySchema,
  type PlatformCategoryUpdate,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { ulid } from 'ulid';
import { isUniqueViolation } from '../prisma/prisma-errors';
import { PrismaService } from '../prisma/prisma.service';
import { assertPlatformAdmin } from './platform-admin-guard';

type Tx = Prisma.TransactionClient;

/** Every category-tree write takes this transaction-level advisory lock (tree checks are global). */
const CATEGORY_TREE_LOCK = 'platform:category-tree';

const WITH_DETAILS = {
  include: { translations: true, _count: { select: { products: true } } },
} satisfies Prisma.CategoryDefaultArgs;
type CategoryRow = Prisma.CategoryGetPayload<typeof WITH_DETAILS>;

function localeText(row: CategoryRow, locale: 'VI' | 'EN'): CategoryLocaleText | null {
  const tr = row.translations.find((t) => t.locale === locale);
  return tr ? { name: tr.name, slug: tr.slug } : null;
}

function toPlatformCategory(row: CategoryRow): PlatformCategory {
  return PlatformCategorySchema.parse({
    id: row.id,
    parentId: row.parentId,
    sortOrder: row.sortOrder,
    commissionBpsOverride: row.commissionBpsOverride,
    translations: { vi: localeText(row, 'VI'), en: localeText(row, 'EN') },
    productCount: row._count.products,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

const bySortOrder = <T extends { sortOrder: number; id: string }>(a: T, b: T): number =>
  a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Platform category management (plan 2026-11-30 T11.3, `/v1/platform/categories`). The table is
 * small, so tree checks load it whole. Every write: `PLATFORM_ADMIN` re-read in the DB, then one
 * advisory lock for the whole tree (two concurrent moves cannot build a cycle together).
 *
 * Invariants: `(locale, slug)` unique (409 `common.error.conflict {field: 'slug', locale}`); no
 * cycles (422 `category.error.cycle`); a live category never sits under an archived one
 * (409 `category.error.archived` / `category.error.has-active-children`); a category with
 * products or subcategories is archived, never deleted (409 `category.error.in-use`).
 */
@Injectable()
export class PlatformCategoriesService {
  private readonly logger = new Logger(PlatformCategoriesService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Every category, archived ones included: parents before children, siblings by sortOrder. */
  async list(): Promise<PlatformCategoryList> {
    const rows = await this.prisma.client.category.findMany(WITH_DETAILS);
    const children = new Map<string | null, CategoryRow[]>();
    const ids = new Set(rows.map((r) => r.id));
    for (const row of rows) {
      // A dangling parent cannot exist (FK), but keep the row visible rather than lose it.
      const key = row.parentId !== null && ids.has(row.parentId) ? row.parentId : null;
      children.set(key, [...(children.get(key) ?? []), row]);
    }
    const ordered: CategoryRow[] = [];
    const visit = (parentId: string | null): void => {
      for (const row of [...(children.get(parentId) ?? [])].sort(bySortOrder)) {
        ordered.push(row);
        visit(row.id);
      }
    };
    visit(null);
    return PlatformCategoryListSchema.parse({ items: ordered.map(toPlatformCategory) });
  }

  /** A new category, last among its siblings. The parent must exist and not be archived. */
  async create(actorId: string, body: PlatformCategoryCreate): Promise<PlatformCategory> {
    const row = await this.write(actorId, async (tx) => {
      if (body.parentId !== null) {
        const parent = await tx.category.findUnique({
          where: { id: body.parentId },
          select: { archivedAt: true },
        });
        if (!parent) throw new DomainError('category.error.not-found', { id: body.parentId });
        if (parent.archivedAt)
          throw new DomainError('category.error.archived', { id: body.parentId });
      }
      await assertSlugsFree(tx, body.translations, null);
      const last = await tx.category.aggregate({
        where: { parentId: body.parentId },
        _max: { sortOrder: true },
      });
      const id = ulid();
      return tx.category.create({
        data: {
          id,
          parentId: body.parentId,
          sortOrder: (last._max.sortOrder ?? -1) + 1,
          commissionBpsOverride: body.commissionBpsOverride,
          translations: {
            create: [
              { id: ulid(), locale: 'VI', ...body.translations.vi },
              { id: ulid(), locale: 'EN', ...body.translations.en },
            ],
          },
        },
        ...WITH_DETAILS,
      });
    });
    this.logger.log({ actorId, categoryId: row.id }, 'category created');
    return toPlatformCategory(row);
  }

  /** Replaces both translations and the commission override. */
  async update(
    actorId: string,
    id: string,
    body: PlatformCategoryUpdate,
  ): Promise<PlatformCategory> {
    const row = await this.write(actorId, async (tx) => {
      await findOrThrow(tx, id);
      await assertSlugsFree(tx, body.translations, id);
      for (const [locale, text] of [
        ['VI', body.translations.vi],
        ['EN', body.translations.en],
      ] as const) {
        await tx.categoryTranslation.upsert({
          where: { categoryId_locale: { categoryId: id, locale } },
          create: { id: ulid(), categoryId: id, locale, ...text },
          update: text,
        });
      }
      return tx.category.update({
        where: { id },
        data: { commissionBpsOverride: body.commissionBpsOverride },
        ...WITH_DETAILS,
      });
    });
    this.logger.log({ actorId, categoryId: id }, 'category updated');
    return toPlatformCategory(row);
  }

  /**
   * New parent + position among its siblings (siblings renumbered 0..n-1). Under itself or a
   * descendant → 422 cycle; under an archived parent (while the category is live) → 409.
   */
  async move(actorId: string, id: string, body: PlatformCategoryMove): Promise<PlatformCategory> {
    const row = await this.write(actorId, async (tx) => {
      const all = await tx.category.findMany({
        select: { id: true, parentId: true, sortOrder: true, archivedAt: true },
      });
      const byId = new Map(all.map((c) => [c.id, c]));
      const target = byId.get(id);
      if (!target) throw new DomainError('category.error.not-found', { id });
      if (body.parentId !== null) {
        const parent = byId.get(body.parentId);
        if (!parent) throw new DomainError('category.error.not-found', { id: body.parentId });
        // Walk up from the new parent: meeting the category itself means a cycle.
        for (
          let cur: typeof parent | undefined = parent;
          cur;
          cur = cur.parentId === null ? undefined : byId.get(cur.parentId)
        ) {
          if (cur.id === id)
            throw new DomainError('category.error.cycle', { id, parentId: body.parentId });
        }
        if (parent.archivedAt && !target.archivedAt) {
          throw new DomainError('category.error.archived', { id: body.parentId });
        }
      }
      const siblings = all
        .filter((c) => c.parentId === body.parentId && c.id !== id)
        .sort(bySortOrder);
      const position = Math.min(body.position, siblings.length);
      const ordered = [...siblings.slice(0, position), target, ...siblings.slice(position)];
      for (const [index, category] of ordered.entries()) {
        if (category.sortOrder !== index || category.id === id) {
          await tx.category.update({
            where: { id: category.id },
            data: { sortOrder: index, ...(category.id === id && { parentId: body.parentId }) },
          });
        }
      }
      return tx.category.findUniqueOrThrow({ where: { id }, ...WITH_DETAILS });
    });
    this.logger.log({ actorId, categoryId: id, parentId: body.parentId }, 'category moved');
    return toPlatformCategory(row);
  }

  /** Hides the category from the storefront (no-op when already archived). Live children → 409. */
  async archive(actorId: string, id: string): Promise<PlatformCategory> {
    const row = await this.write(actorId, async (tx) => {
      const current = await findOrThrow(tx, id);
      if (current.archivedAt)
        return tx.category.findUniqueOrThrow({ where: { id }, ...WITH_DETAILS });
      const liveChildren = await tx.category.count({ where: { parentId: id, archivedAt: null } });
      if (liveChildren > 0) {
        throw new DomainError('category.error.has-active-children', { id, children: liveChildren });
      }
      return tx.category.update({
        where: { id },
        data: { archivedAt: new Date() },
        ...WITH_DETAILS,
      });
    });
    this.logger.log({ actorId, categoryId: id }, 'category archived');
    return toPlatformCategory(row);
  }

  /** Back on the storefront (no-op when live). An archived parent must be restored first → 409. */
  async restore(actorId: string, id: string): Promise<PlatformCategory> {
    const row = await this.write(actorId, async (tx) => {
      const current = await findOrThrow(tx, id);
      if (!current.archivedAt)
        return tx.category.findUniqueOrThrow({ where: { id }, ...WITH_DETAILS });
      if (current.parentId !== null) {
        const parent = await tx.category.findUnique({
          where: { id: current.parentId },
          select: { archivedAt: true },
        });
        if (parent?.archivedAt)
          throw new DomainError('category.error.archived', { id: current.parentId });
      }
      return tx.category.update({ where: { id }, data: { archivedAt: null }, ...WITH_DETAILS });
    });
    this.logger.log({ actorId, categoryId: id }, 'category restored');
    return toPlatformCategory(row);
  }

  /**
   * Deletes an empty category (no products, no subcategories); otherwise 409 — archive it.
   * The row is locked `FOR UPDATE` before counting links: a vendor product save links categories
   * under `FOR SHARE` on their rows (and every link insert takes the FK's key-share lock), so it
   * either commits first — and the count below sees its link — or waits and then finds the
   * category gone. Without the lock a link committed between the count and the delete would be
   * dropped silently by the `ON DELETE CASCADE`.
   */
  async remove(actorId: string, id: string): Promise<void> {
    await this.write(actorId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM categories WHERE id = ${id} FOR UPDATE`;
      await findOrThrow(tx, id);
      const [products, children] = await Promise.all([
        tx.productCategory.count({ where: { categoryId: id } }),
        tx.category.count({ where: { parentId: id } }),
      ]);
      if (products > 0 || children > 0) {
        throw new DomainError('category.error.in-use', { id, products, children });
      }
      await tx.category.delete({ where: { id } });
    });
    this.logger.log({ actorId, categoryId: id }, 'category deleted');
  }

  /** Admin re-check + tree lock, then `fn`; a lost race on the slug index → the same 409. */
  private async write<T>(actorId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        await assertPlatformAdmin(tx, actorId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CATEGORY_TREE_LOCK}))`;
        return fn(tx);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new DomainError('common.error.conflict', { field: 'slug' });
      throw error;
    }
  }
}

async function findOrThrow(tx: Tx, id: string) {
  const row = await tx.category.findUnique({
    where: { id },
    select: { id: true, parentId: true, archivedAt: true },
  });
  if (!row) throw new DomainError('category.error.not-found', { id });
  return row;
}

/** Each locale's slug must not belong to another category (`exceptId` = the one being edited). */
async function assertSlugsFree(
  tx: Tx,
  translations: { vi: CategoryLocaleText; en: CategoryLocaleText },
  exceptId: string | null,
): Promise<void> {
  for (const [locale, text] of [
    ['VI', translations.vi],
    ['EN', translations.en],
  ] as const) {
    const clash = await tx.categoryTranslation.findFirst({
      where: { locale, slug: text.slug, ...(exceptId && { categoryId: { not: exceptId } }) },
      select: { id: true },
    });
    if (clash) throw new DomainError('common.error.conflict', { field: 'slug', locale });
  }
}
