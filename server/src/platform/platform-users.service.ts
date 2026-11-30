import { Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  type PlatformRole,
  type PlatformUser,
  type PlatformUserDetail,
  PlatformUserDetailSchema,
  type PlatformUserListQuery,
  type PlatformUserPage,
  PlatformUserPageSchema,
  PlatformUserSchema,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { ulid } from 'ulid';
import { type AuditEntry, insertAuditLog, withAuditResult } from '../audit/audit.service';
import { cursorPageArgs, toPage } from '../common/pagination';
import { TokenService } from '../auth/token.service';
import { UserAccessStore } from '../auth/user-access.store';
import { PrismaService } from '../prisma/prisma.service';
import { assertPlatformAdmin } from './platform-admin-guard';

const WITH_ROLES = {
  include: { roles: { select: { role: true } } },
} satisfies Prisma.UserDefaultArgs;
type UserRow = Prisma.UserGetPayload<typeof WITH_ROLES>;

function toPlatformUser(row: UserRow): PlatformUser {
  return PlatformUserSchema.parse({
    id: row.id,
    email: row.email,
    name: row.name,
    roles: [...new Set(row.roles.map((r) => r.role))],
    createdAt: row.createdAt.toISOString(),
    status: row.status,
  });
}

const DETAIL = {
  include: {
    roles: { select: { role: true } },
    bannedBy: { select: { name: true } },
    ownedVendors: {
      select: { id: true, displayName: true, status: true },
      orderBy: { createdAt: 'asc' },
    },
    _count: { select: { orders: true } },
  },
} satisfies Prisma.UserDefaultArgs;
type UserDetailRow = Prisma.UserGetPayload<typeof DETAIL>;

function toPlatformUserDetail(row: UserDetailRow): PlatformUserDetail {
  return PlatformUserDetailSchema.parse({
    ...toPlatformUser(row),
    avatarUrl: row.avatarUrl,
    bannedAt: row.bannedAt?.toISOString() ?? null,
    bannedReason: row.bannedReason,
    bannedById: row.bannedById,
    bannedByName: row.bannedBy?.name ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    termsVersion: row.termsVersion,
    termsAcceptedAt: row.termsAcceptedAt?.toISOString() ?? null,
    orderCount: row._count.orders,
    ownedVendors: row.ownedVendors,
  });
}

/** Serialises every change to the set of platform admins (last-admin guard). */
const ADMIN_ROLES_LOCK = 'platform-admin-roles';

/**
 * Platform role management. Granted/revoked roles reach the user's JWT on their next refresh;
 * a revoked admin's current access token stays valid for up to 15 minutes (no denylist yet).
 */
@Injectable()
export class PlatformUsersService {
  private readonly logger = new Logger(PlatformUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: UserAccessStore,
    private readonly tokens: TokenService,
  ) {}

  async detail(userId: string): Promise<PlatformUserDetail> {
    const row = await this.prisma.client.user.findUnique({ where: { id: userId }, ...DETAIL });
    if (!row) throw new DomainError('common.error.not-found', { id: userId });
    return toPlatformUserDetail(row);
  }

  /**
   * Bans a user (decision G7): `status = BANNED` + reason / actor / time, then the Redis flag that
   * makes `JwtAuthGuard` refuse their live access tokens (refresh and OAuth login re-read the
   * status). An admin cannot ban themselves (403 `self-ban`) nor a PLATFORM_ADMIN (403
   * `target-is-admin` — revoke the role first); a DELETED account → 409 `account-deleted`. Banning
   * a BANNED user keeps the first ban (no-op) but re-sets the flag. The flag is written last inside
   * the transaction, under the advisory lock unban takes too: a Redis error rolls the ban back, and
   * a concurrent ban / unban cannot leave the DB and the flag disagreeing. The target's `users` row
   * is locked (`FOR UPDATE`, as account deletion does) before its status is read and the write is
   * conditional on that status, so a deletion committing meanwhile is seen (409) and never
   * overwritten. After the commit every refresh-token family of the user is revoked
   * (`TokenService.revokeAllAfterCommit` → the T11.5 session index), so no session survives to its
   * next refresh (best effort: a Redis error is logged — the refresh would still re-read the status and
   * refuse). The user's shops are not suspended — that stays a vendor action.
   */
  async ban(actorId: string, userId: string, reason: string): Promise<PlatformUserDetail> {
    if (actorId === userId) throw new DomainError('common.error.forbidden', { reason: 'self-ban' });
    await this.prisma.client.$transaction(async (tx) => {
      // Same advisory lock as role changes: a concurrent grant of PLATFORM_ADMIN cannot slip in
      // between the admin check and the ban.
      await this.lock(tx);
      await assertPlatformAdmin(tx, actorId);
      await this.lockUser(tx, userId);
      const target = await tx.user.findUnique({
        where: { id: userId },
        select: {
          status: true,
          roles: { where: { role: 'PLATFORM_ADMIN' }, select: { id: true } },
        },
      });
      if (!target) throw new DomainError('common.error.not-found', { id: userId });
      if (target.status === 'DELETED') {
        throw new DomainError('common.error.conflict', { reason: 'account-deleted' });
      }
      if (target.roles.length > 0) {
        throw new DomainError('common.error.forbidden', { reason: 'target-is-admin' });
      }
      if (target.status === 'ACTIVE') {
        const { count } = await tx.user.updateMany({
          where: { id: userId, status: 'ACTIVE' },
          data: {
            status: 'BANNED',
            bannedAt: new Date(),
            bannedReason: reason,
            bannedById: actorId,
          },
        });
        // Unreachable while the row lock is held; a guard, never a silent overwrite.
        if (count !== 1)
          throw new DomainError('common.error.conflict', { reason: 'status-changed' });
      }
      await this.access.block(userId, 'BANNED');
    });
    await this.tokens.revokeAllAfterCommit(userId, 'ban');
    this.logger.log({ actorId, userId }, 'user banned');
    return this.detail(userId);
  }

  /**
   * Lifts a ban: BANNED → ACTIVE (ban fields cleared) and the Redis flag removed. ACTIVE is a
   * no-op; DELETED → 409 `account-deleted`. Same locks (advisory + user row) and flag-last order
   * as `ban`. Sessions revoked by the ban stay revoked: the user signs in again.
   */
  async unban(actorId: string, userId: string): Promise<PlatformUserDetail> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.lock(tx);
      await assertPlatformAdmin(tx, actorId);
      await this.lockUser(tx, userId);
      const target = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
      if (!target) throw new DomainError('common.error.not-found', { id: userId });
      if (target.status === 'DELETED') {
        throw new DomainError('common.error.conflict', { reason: 'account-deleted' });
      }
      if (target.status === 'BANNED') {
        await tx.user.updateMany({
          where: { id: userId, status: 'BANNED' },
          data: { status: 'ACTIVE', bannedAt: null, bannedReason: null, bannedById: null },
        });
      }
      await this.access.unblock(userId);
    });
    this.logger.log({ actorId, userId }, 'user unbanned');
    return this.detail(userId);
  }

  async list(query: PlatformUserListQuery): Promise<PlatformUserPage> {
    const args = cursorPageArgs(query);
    const rows = await this.prisma.client.user.findMany({
      ...args,
      where: {
        ...(query.q && {
          OR: [
            { email: { contains: query.q, mode: 'insensitive' } },
            { name: { contains: query.q, mode: 'insensitive' } },
          ],
        }),
        ...args.where,
      },
      ...WITH_ROLES,
    });
    const page = toPage(rows, query);
    return PlatformUserPageSchema.parse({
      items: page.items.map(toPlatformUser),
      nextCursor: page.nextCursor,
    });
  }

  /** Grants a platform role; already held is a no-op (the unique index does not cover NULL vendor ids). */
  async grant(
    actorId: string,
    userId: string,
    role: PlatformRole,
    audit: AuditEntry,
  ): Promise<PlatformUser> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      await this.lock(tx);
      await assertPlatformAdmin(tx, actorId);
      const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!exists) throw new DomainError('common.error.not-found', { id: userId });
      const held = await tx.userRole.findFirst({ where: { userId, role, vendorId: null } });
      if (!held) await tx.userRole.create({ data: { id: ulid(), userId, role, vendorId: null } });
      await insertAuditLog(tx, withAuditResult(audit, { changed: !held }));
      return tx.user.findUniqueOrThrow({ where: { id: userId }, ...WITH_ROLES });
    });
    this.logger.log({ actorId, userId, role }, 'platform role granted');
    return toPlatformUser(row);
  }

  /**
   * Revokes a platform role; not held is a no-op. An admin cannot remove their own
   * PLATFORM_ADMIN (403) and the last PLATFORM_ADMIN can never be removed (409).
   */
  async revoke(
    actorId: string,
    userId: string,
    role: PlatformRole,
    audit: AuditEntry,
  ): Promise<PlatformUser> {
    if (role === 'PLATFORM_ADMIN' && actorId === userId) {
      throw new DomainError('common.error.forbidden', { reason: 'self-demotion' });
    }
    const row = await this.prisma.client.$transaction(async (tx) => {
      await this.lock(tx);
      await assertPlatformAdmin(tx, actorId);
      const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!exists) throw new DomainError('common.error.not-found', { id: userId });
      const held = await tx.userRole.findFirst({ where: { userId, role, vendorId: null } });
      if (held) {
        if (role === 'PLATFORM_ADMIN') {
          const others = await tx.userRole.count({
            where: { role: 'PLATFORM_ADMIN', userId: { not: userId } },
          });
          if (others === 0) {
            throw new DomainError('common.error.conflict', { reason: 'last-platform-admin' });
          }
        }
        await tx.userRole.deleteMany({ where: { userId, role, vendorId: null } });
      }
      await insertAuditLog(tx, withAuditResult(audit, { changed: held !== null }));
      return tx.user.findUniqueOrThrow({ where: { id: userId }, ...WITH_ROLES });
    });
    this.logger.log({ actorId, userId, role }, 'platform role revoked');
    return toPlatformUser(row);
  }

  private async lock(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ADMIN_ROLES_LOCK}))`;
  }

  /**
   * Row lock on the ban / unban target, taken after the advisory lock (account deletion takes only
   * the row lock, so the order cannot deadlock). An unknown id locks nothing; the caller's read
   * then answers 404.
   */
  private async lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  }
}
