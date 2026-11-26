import { DomainError } from '@repo/core';
import type { Prisma } from '@repo/db';

/**
 * Re-checks in the database that the actor still holds PLATFORM_ADMIN. The JWT can be up to 15
 * minutes stale, so a just-demoted admin must not be able to change settings or roles.
 */
export async function assertPlatformAdmin(
  tx: Prisma.TransactionClient,
  actorId: string,
): Promise<void> {
  const held = await tx.userRole.findFirst({
    where: { userId: actorId, role: 'PLATFORM_ADMIN', vendorId: null },
    select: { id: true },
  });
  if (!held) throw new DomainError('common.error.forbidden', { reason: 'not-platform-admin' });
}

/**
 * Separation of duties for moderation: a platform user who owns or staffs the target vendor must
 * not suspend / reactivate it or block / unblock its products (they could undo a colleague's
 * sanction). Same idea as the application self-review and own-order refund rules.
 */
export async function assertNotVendorMember(
  tx: Prisma.TransactionClient,
  actorId: string,
  vendorId: string,
): Promise<void> {
  const member = await tx.userRole.count({
    where: { userId: actorId, vendorId, role: { in: ['VENDOR_OWNER', 'VENDOR_STAFF'] } },
  });
  if (member > 0) throw new DomainError('common.error.forbidden', { reason: 'self-moderation' });
}
