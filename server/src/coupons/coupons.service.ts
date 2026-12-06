import { Injectable, Logger } from '@nestjs/common';
import {
  type CouponAdmin,
  type CouponAdminPage,
  CouponAdminPageSchema,
  CouponAdminSchema,
  type CouponDetail,
  CouponDetailSchema,
  type CouponInput,
  type CouponListQuery,
  type CouponStatus,
  type Currency,
  DomainError,
  couponStatus,
} from '@repo/core';
import { type Prisma, toDbAmount, toMoney } from '@repo/db';
import { ulid } from 'ulid';
import { cursorPageArgs, toPage } from '../common/pagination';
import { assertVendorOwner } from '../crm/crm-access';
import { assertPlatformAdmin } from '../platform/platform-admin-guard';
import { isUniqueViolation } from '../prisma/prisma-errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertCurrencySupported,
  assertVendorActive,
  assertWalletCurrency,
  supportedCurrencies,
} from '../vendor/vendor-scope';

type Tx = Prisma.TransactionClient;
type CouponRow = Prisma.CouponGetPayload<object>;

/** Who owns the coupons an endpoint manages: the platform, or the caller's vendor (`req.user`). */
export type CouponOwner = { scope: 'PLATFORM' } | { scope: 'VENDOR'; vendorId: string };

/**
 * Fields that decide what a redemption was worth. While a coupon has redemptions they are frozen
 * (409 `coupon.error.in-use {field}`): changing them would rewrite what placed orders got.
 * Still editable: `endsAt`, `maxRedemptions` (not below the uses counted), `perUserLimit`,
 * `isActive`. "Redemptions" are the live rows: an order cancelled or expired before payment
 * deletes its rows (cancellation contract), so a coupon used only by such orders is editable
 * again — no paid order got its value, and the order keeps its own discount snapshot. Paid orders
 * never lose their rows (refunds keep them), and checkout locks the coupon row like this update,
 * so an order cannot be placed against a value that is being changed.
 */
const FROZEN_WHEN_USED = [
  'code',
  'discountType',
  'discountValue',
  'minSpendAmount',
  'currency',
  'startsAt',
] as const;

type CouponData = Pick<
  CouponRow,
  | 'code'
  | 'discountType'
  | 'discountValue'
  | 'currency'
  | 'minSpendAmount'
  | 'maxRedemptions'
  | 'perUserLimit'
  | 'startsAt'
  | 'endsAt'
  | 'isActive'
>;

function ownerWhere(owner: CouponOwner): Prisma.CouponWhereInput {
  return owner.scope === 'PLATFORM'
    ? { scope: 'PLATFORM', vendorId: null }
    : { scope: 'VENDOR', vendorId: owner.vendorId };
}

function statusWhere(status: CouponStatus, now: Date): Prisma.CouponWhereInput {
  switch (status) {
    case 'DISABLED':
      return { isActive: false };
    case 'SCHEDULED':
      return { isActive: true, startsAt: { gt: now } };
    case 'EXPIRED':
      return { isActive: true, endsAt: { lte: now } };
    case 'ACTIVE':
      return { isActive: true, startsAt: { lte: now }, endsAt: { gt: now } };
  }
}

/** API body → DB columns. FIXED → currency of the discount; PERCENT → of `minSpend`, or none. */
function toData(body: CouponInput): CouponData {
  const fixed = body.discountType === 'FIXED';
  return {
    code: body.code,
    discountType: body.discountType,
    discountValue: fixed ? toDbAmount(body.discount) : BigInt(body.discountBps),
    currency: fixed ? body.discount.currency : (body.minSpend?.currency ?? null),
    minSpendAmount: body.minSpend === null ? null : toDbAmount(body.minSpend),
    maxRedemptions: body.maxRedemptions,
    perUserLimit: body.perUserLimit,
    startsAt: new Date(body.startsAt),
    endsAt: new Date(body.endsAt),
    isActive: body.isActive,
  };
}

/**
 * Coupon management for the platform console (`/v1/platform/coupons`) and the vendor portal
 * (`/v1/vendor/coupons`), plan 2026-11-30 T11.3. Same `Coupon` model and pricing rules as
 * checkout; the owner always comes from the endpoint + `req.user`, never the body.
 *
 * - Codes are stored uppercase (`CouponCodeSchema`) and compared case-insensitively, like checkout.
 *   Two namespaces: a platform code must not exist on another platform coupon, a vendor code not
 *   on the vendor's own coupons → 409 `common.error.conflict {field: 'code'}`. A vendor is never
 *   told whether a platform coupon uses the code (that 409 would let any shop owner enumerate
 *   unannounced platform codes, and squat them); checkout gives an **active** platform coupon
 *   precedence over vendor coupons with the same code. An advisory lock per code serialises
 *   concurrent creates / renames of the same code.
 * - Currency: must be supported; a vendor coupon's must be the vendor's wallet currency.
 * - Writes: platform → `PLATFORM_ADMIN` re-read; vendor → ACTIVE vendor + `VENDOR_OWNER` re-read.
 */
@Injectable()
export class CouponsService {
  private readonly logger = new Logger(CouponsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(owner: CouponOwner, query: CouponListQuery): Promise<CouponAdminPage> {
    const now = new Date();
    const args = cursorPageArgs(query);
    const rows = await this.prisma.client.coupon.findMany({
      ...args,
      where: {
        ...ownerWhere(owner),
        ...(query.status && statusWhere(query.status, now)),
        ...(query.q && { code: { contains: query.q, mode: 'insensitive' } }),
        ...args.where,
      },
    });
    const page = toPage(rows, query);
    const counts = await this.prisma.client.couponRedemption.groupBy({
      by: ['couponId'],
      where: { couponId: { in: page.items.map((r) => r.id) } },
      _count: { _all: true },
    });
    const countOf = new Map(counts.map((c) => [c.couponId, c._count._all]));
    const fallback = await defaultCurrency(this.prisma.client);
    return CouponAdminPageSchema.parse({
      items: page.items.map((row) => toCouponAdmin(row, countOf.get(row.id) ?? 0, now, fallback)),
      nextCursor: page.nextCursor,
    });
  }

  /** The coupon + its usage. Another owner's coupon → 404 `coupon.error.not-found`. */
  async detail(owner: CouponOwner, id: string): Promise<CouponDetail> {
    const db = this.prisma.client;
    const row = await db.coupon.findFirst({ where: { id, ...ownerWhere(owner) } });
    if (!row) throw new DomainError('coupon.error.not-found', { id });
    const [aggregate, customers, totals] = await Promise.all([
      db.couponRedemption.aggregate({
        where: { couponId: id },
        _count: { _all: true },
        _max: { redeemedAt: true },
      }),
      db.couponRedemption.groupBy({ by: ['userId'], where: { couponId: id } }),
      db.couponRedemption.groupBy({
        by: ['currency'],
        where: { couponId: id },
        _sum: { discountAmount: true },
        orderBy: { currency: 'asc' },
      }),
    ]);
    const redemptionCount = aggregate._count._all;
    return CouponDetailSchema.parse({
      coupon: toCouponAdmin(row, redemptionCount, new Date(), await defaultCurrency(db)),
      stats: {
        redemptionCount,
        customerCount: customers.length,
        discountTotals: totals.map((t) => toMoney(t._sum.discountAmount ?? 0n, t.currency)),
        lastRedeemedAt: aggregate._max.redeemedAt?.toISOString() ?? null,
      },
    });
  }

  async create(owner: CouponOwner, actorId: string, body: CouponInput): Promise<CouponAdmin> {
    const data = toData(body);
    const row = await this.write(owner, actorId, async (tx) => {
      await assertCurrency(tx, owner, data.currency);
      await lockCode(tx, data.code);
      await assertCodeFree(tx, owner, data.code, null);
      return tx.coupon.create({
        data: {
          id: ulid(),
          scope: owner.scope,
          vendorId: owner.scope === 'VENDOR' ? owner.vendorId : null,
          ...data,
        },
      });
    });
    this.logger.log({ actorId, couponId: row.id, scope: owner.scope }, 'coupon created');
    return toCouponAdmin(row, 0, new Date(), await defaultCurrency(this.prisma.client));
  }

  /**
   * Full replace. Once redeemed, only `endsAt` / limits / `isActive` may differ from the stored
   * values (409 `coupon.error.in-use {field}` for the first frozen field that changed), and
   * `maxRedemptions` may not drop below the uses counted (422 `{field: 'maxRedemptions', min}`).
   */
  async update(
    owner: CouponOwner,
    actorId: string,
    id: string,
    body: CouponInput,
  ): Promise<CouponAdmin> {
    const data = toData(body);
    const { row, used } = await this.write(owner, actorId, async (tx) => {
      const current = await lockCoupon(tx, owner, id);
      const used = await tx.couponRedemption.count({ where: { couponId: id } });
      if (used > 0) {
        const fallback = await defaultCurrency(tx);
        const changed = FROZEN_WHEN_USED.find((field) =>
          field === 'currency'
            ? decisiveCurrency(current, fallback) !== decisiveCurrency(data, fallback)
            : !sameValue(current[field], data[field]),
        );
        if (changed) throw new DomainError('coupon.error.in-use', { id, field: changed });
        // A cap below the uses already counted would describe a coupon that was over-redeemed.
        if (data.maxRedemptions !== null && data.maxRedemptions < used) {
          throw new DomainError('common.error.validation-failed', {
            field: 'maxRedemptions',
            min: used,
          });
        }
        // Same effective currency: keep the stored column (a legacy NULL, or the currency of a
        // bare PERCENT coupon, is not rewritten by an edit of the end date / limits).
        data.currency = current.currency;
      }
      await assertCurrency(tx, owner, data.currency);
      if (data.code.toUpperCase() !== current.code.toUpperCase()) {
        await lockCode(tx, data.code);
        await assertCodeFree(tx, owner, data.code, id);
      }
      return { row: await tx.coupon.update({ where: { id }, data }), used };
    });
    this.logger.log({ actorId, couponId: id, scope: owner.scope }, 'coupon updated');
    return toCouponAdmin(row, used, new Date(), await defaultCurrency(this.prisma.client));
  }

  /** Switch on / off (allowed whether or not the coupon was used). */
  async setActive(
    owner: CouponOwner,
    actorId: string,
    id: string,
    isActive: boolean,
  ): Promise<CouponAdmin> {
    const { row, used } = await this.write(owner, actorId, async (tx) => {
      await lockCoupon(tx, owner, id);
      const used = await tx.couponRedemption.count({ where: { couponId: id } });
      return { row: await tx.coupon.update({ where: { id }, data: { isActive } }), used };
    });
    this.logger.log({ actorId, couponId: id, isActive }, 'coupon switched');
    return toCouponAdmin(row, used, new Date(), await defaultCurrency(this.prisma.client));
  }

  /** Owner checks in the DB, then `fn` in the same transaction; a lost code race → 409. */
  private async write<T>(
    owner: CouponOwner,
    actorId: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        if (owner.scope === 'PLATFORM') {
          await assertPlatformAdmin(tx, actorId);
        } else {
          await assertVendorActive(tx, owner.vendorId);
          await assertVendorOwner(tx, actorId, owner.vendorId);
        }
        return fn(tx);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new DomainError('common.error.conflict', { field: 'code' });
      throw error;
    }
  }
}

async function defaultCurrency(db: Pick<Tx, 'platformSettings'>): Promise<Currency> {
  const settings = await db.platformSettings.findFirst({ select: { defaultCurrency: true } });
  if (!settings)
    throw new DomainError('common.error.internal', { reason: 'platform-settings-missing' });
  return settings.defaultCurrency;
}

/**
 * DB row → console read. `fallback` (the platform default currency) only prices legacy rows that
 * carry an amount without a currency.
 */
function toCouponAdmin(
  row: CouponRow,
  redemptionCount: number,
  now: Date,
  fallback: Currency,
): CouponAdmin {
  const currency = row.currency ?? fallback;
  const discount =
    row.discountType === 'FIXED'
      ? { discountType: 'FIXED', discount: toMoney(row.discountValue, currency) }
      : { discountType: 'PERCENT', discountBps: Number(row.discountValue) };
  const startsAt = row.startsAt.toISOString();
  const endsAt = row.endsAt.toISOString();
  return CouponAdminSchema.parse({
    id: row.id,
    scope: row.scope,
    vendorId: row.vendorId,
    code: row.code,
    startsAt,
    endsAt,
    minSpend: row.minSpendAmount === null ? null : toMoney(row.minSpendAmount, currency),
    maxRedemptions: row.maxRedemptions,
    perUserLimit: row.perUserLimit,
    isActive: row.isActive,
    redemptionCount,
    status: couponStatus({ isActive: row.isActive, startsAt, endsAt }, now),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...discount,
  });
}

/**
 * The currency that shapes a coupon's value: FIXED amounts and minimum spends are priced in it (a
 * legacy row without one is shown in the platform default — `fallback`); a PERCENT coupon without
 * a minimum spend applies to any order currency, so it has none.
 */
function decisiveCurrency(
  row: Pick<CouponData, 'discountType' | 'minSpendAmount' | 'currency'>,
  fallback: Currency,
): Currency | null {
  return row.discountType === 'FIXED' || row.minSpendAmount !== null
    ? (row.currency ?? fallback)
    : null;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === 'string' && typeof b === 'string') return a.toUpperCase() === b.toUpperCase();
  return a === b;
}

async function lockCoupon(tx: Tx, owner: CouponOwner, id: string): Promise<CouponRow> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM coupons WHERE id = ${id} FOR UPDATE`;
  const row =
    locked.length === 0 ? null : await tx.coupon.findFirst({ where: { id, ...ownerWhere(owner) } });
  if (!row) throw new DomainError('coupon.error.not-found', { id });
  return row;
}

async function lockCode(tx: Tx, code: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`coupon-code:${code.toUpperCase()}`}, 0))`;
}

async function assertCodeFree(
  tx: Tx,
  owner: CouponOwner,
  code: string,
  exceptId: string | null,
): Promise<void> {
  // Own namespace only: matching platform coupons for a vendor would leak their codes.
  const scopeFilter: Prisma.CouponWhereInput =
    owner.scope === 'PLATFORM' ? { vendorId: null } : { vendorId: owner.vendorId };
  const clash = await tx.coupon.findFirst({
    where: {
      code: { equals: code, mode: 'insensitive' },
      ...scopeFilter,
      ...(exceptId && { id: { not: exceptId } }),
    },
    select: { id: true },
  });
  if (clash) throw new DomainError('common.error.conflict', { field: 'code' });
}

async function assertCurrency(
  tx: Tx,
  owner: CouponOwner,
  currency: Currency | null,
): Promise<void> {
  if (currency === null) return;
  assertCurrencySupported(await supportedCurrencies(tx), currency, 'currency');
  if (owner.scope === 'VENDOR') await assertWalletCurrency(tx, owner.vendorId, currency);
}
