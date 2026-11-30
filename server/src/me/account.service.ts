import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AccountExport,
  AccountExportSchema,
  DomainError,
  type MeResponse,
  NotificationSchema,
  TERMS_VERSION,
  type ZaloSkipReason,
} from '@repo/core';
import { type Prisma, toMoney } from '@repo/db';
import { AuthService } from '../auth/auth.service';
import { UserAccessStore } from '../auth/user-access.store';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { applyConsentChange, ensurePreference } from '../crm-consent/consent.service';
import { ORDER_DETAIL_ARGS, toOrder } from '../orders/order-view';
import { PrismaService } from '../prisma/prisma.service';
import { maskTail } from '../vendor-applications/vendor-applications.service';

/** Sub-order states after which nothing more happens to an order (no money, no goods in flight). */
const FINISHED_SUB_ORDER = ['COMPLETED', 'REFUNDED', 'CANCELLED'] as const;

const CUSTOMER_DELETED: ZaloSkipReason = 'customer-deleted';

/** Deletion can wait on the user row lock (checkout, vendor application) and touches many tables. */
const DELETE_TX = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * Accounts & legal (decision G7): terms acceptance, account deletion (in-place anonymisation) and
 * the personal-data export. Everything is scoped to the caller (`req.user.id`).
 */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly access: UserAccessStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Records acceptance of the current terms. `version` must be `TERMS_VERSION` (else 409
   * `terms.error.version-mismatch`: the page showed an older text). Accepting the version already
   * accepted keeps the first `termsAcceptedAt`.
   */
  async acceptTerms(userId: string, version: string): Promise<MeResponse> {
    if (version !== TERMS_VERSION) {
      throw new DomainError('terms.error.version-mismatch', { current: TERMS_VERSION });
    }
    const { count } = await this.prisma.client.user.updateMany({
      // `NOT (terms_version = …)` is NULL for a never-accepted user, hence the explicit OR.
      where: {
        id: userId,
        status: 'ACTIVE',
        OR: [{ termsVersion: null }, { termsVersion: { not: TERMS_VERSION } }],
      },
      data: { termsVersion: TERMS_VERSION, termsAcceptedAt: new Date() },
    });
    if (count === 0) {
      const exists = await this.prisma.client.user.count({
        where: { id: userId, status: 'ACTIVE' },
      });
      if (exists === 0) throw new DomainError('common.error.unauthorized');
    }
    return this.auth.getMe(userId);
  }

  /**
   * Deletes the caller's account (decision G7) by anonymising it in place — the row stays because
   * orders (with their address snapshots, kept for accounting), payments, ledger lines, refunds and
   * reviews reference it. One transaction, the user row locked first (`FOR UPDATE`: checkout and
   * vendor applications lock it too, so none of them can slip in between the checks and the
   * erasure):
   *
   * 1. Refused (409) while the user holds a platform role (`account.error.platform-role`), owns a
   *    shop of any status (`account.error.owns-vendor` — there is no shop-closure flow), has a
   *    PENDING vendor application (`account.error.pending-vendor-application`), or has an order
   *    still moving: a sub-order not COMPLETED / REFUNDED / CANCELLED or a PENDING refund
   *    (`account.error.open-orders`).
   * 2. CRM consent withdrawn for every shop the user bought from or has a preference with
   *    (marketing opt-out + service opt-out, `crm_consent_events` source `ACCOUNT_DELETION`); the
   *    user's SCHEDULED CRM messages → SKIPPED `OPTED_OUT`, PENDING Zalo messages of their orders →
   *    SKIPPED `customer-deleted`.
   * 3. Addresses, OAuth identities (a later sign-in with the same provider creates a NEW account),
   *    cart, notifications, shop tags + notes about the user and every role are deleted.
   * 4. `User`: email / avatar null, name `''` (reviews then show the anonymous `*`), status
   *    DELETED, `deletedAt`. Terms acceptance and consent events stay as evidence.
   *
   * Then the Redis flag kills the live access tokens; refresh tokens die at their next use
   * (refresh re-reads the status and revokes the family). Already DELETED: no-op.
   */
  async deleteAccount(userId: string): Promise<void> {
    const now = new Date();
    await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      if (locked.length === 0) throw new DomainError('common.error.unauthorized');
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { status: true, roles: { select: { role: true } } },
      });
      if (user.status === 'DELETED') return;
      await this.assertDeletable(tx, userId, user.roles);
      await this.withdrawConsent(tx, userId, now);
      await this.erase(tx, userId, now);
    }, DELETE_TX);
    await this.access.block(userId, 'DELETED');
    this.logger.log({ userId }, 'account deleted (anonymised)');
  }

  /** Everything the platform holds about the caller as a person (`AccountExport`). */
  async exportData(userId: string): Promise<AccountExport> {
    const db = this.prisma.client;
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        oauthIdentities: { orderBy: { createdAt: 'asc' } },
        roles: { orderBy: { createdAt: 'asc' } },
        addresses: { orderBy: { id: 'asc' } },
        cart: { include: { items: { orderBy: { createdAt: 'asc' } } } },
        reviews: { orderBy: { id: 'asc' } },
        notifications: { orderBy: { id: 'asc' } },
        vendorPreferences: { orderBy: { createdAt: 'asc' } },
        crmConsentEvents: { orderBy: { id: 'asc' } },
        vendorApplications: { orderBy: { id: 'asc' } },
        couponRedemptions: { orderBy: { id: 'asc' } },
      },
    });
    if (!user) throw new DomainError('common.error.unauthorized');
    const orders = await db.order.findMany({
      where: { customerId: userId },
      orderBy: { id: 'asc' },
      ...ORDER_DETAIL_ARGS,
    });
    const iso = (d: Date | null) => d?.toISOString() ?? null;

    return AccountExportSchema.parse({
      exportedAt: new Date().toISOString(),
      profile: {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl,
        primaryLocale: user.primaryLocale,
        status: user.status,
        termsVersion: user.termsVersion,
        termsAcceptedAt: iso(user.termsAcceptedAt),
        createdAt: user.createdAt.toISOString(),
      },
      oauthIdentities: user.oauthIdentities.map((i) => ({
        provider: i.provider,
        emailVerified: i.emailVerified,
        createdAt: i.createdAt.toISOString(),
      })),
      roles: user.roles.map((r) => ({ role: r.role, vendorId: r.vendorId })),
      addresses: user.addresses.map((a) => ({
        id: a.id,
        recipientName: a.recipientName,
        phone: a.phone,
        line1: a.line1,
        line2: a.line2,
        ward: a.ward,
        district: a.district,
        city: a.city,
        country: a.country,
        isDefault: a.isDefault,
      })),
      cartItems: (user.cart?.items ?? []).map((item) => ({
        variantId: item.variantId,
        quantity: item.quantity,
        addedAt: item.createdAt.toISOString(),
      })),
      orders: orders.map((order) => toOrder(order, user.primaryLocale)),
      couponRedemptions: user.couponRedemptions.map((r) => ({
        couponId: r.couponId,
        orderId: r.orderId,
        discount: toMoney(r.discountAmount, r.currency),
        redeemedAt: r.redeemedAt.toISOString(),
      })),
      reviews: user.reviews.map((r) => ({
        id: r.id,
        productId: r.productId,
        subOrderId: r.subOrderId,
        rating: r.rating,
        body: r.body,
        createdAt: r.createdAt.toISOString(),
      })),
      notifications: user.notifications.map((n) =>
        NotificationSchema.parse({
          id: n.id,
          vendorId: n.vendorId,
          title: n.title,
          body: n.body,
          linkPath: n.linkPath,
          readAt: iso(n.readAt),
          createdAt: n.createdAt.toISOString(),
        }),
      ),
      vendorPreferences: user.vendorPreferences.map((p) => ({
        vendorId: p.vendorId,
        marketingOptInAt: iso(p.marketingOptInAt),
        marketingOptOutAt: iso(p.marketingOptOutAt),
        serviceOptOutAt: iso(p.serviceOptOutAt),
      })),
      consentEvents: user.crmConsentEvents.map((e) => ({
        vendorId: e.vendorId,
        action: e.action,
        source: e.source,
        createdAt: e.createdAt.toISOString(),
      })),
      vendorApplications: user.vendorApplications.map((a) => ({
        id: a.id,
        status: a.status,
        displayName: a.displayName,
        slug: a.slug,
        taxIdMasked: maskTail(a.taxId),
        nationalIdNumberMasked: maskTail(a.nationalIdNumber),
        bankName: a.bankName,
        bankAccountNumberMasked: maskTail(a.bankAccountNumber),
        accountHolder: a.accountHolder,
        sellerAgreementVersion: a.sellerAgreementVersion,
        rejectReason: a.rejectReason,
        reviewedAt: iso(a.reviewedAt),
        createdAt: a.createdAt.toISOString(),
      })),
    });
  }

  private async assertDeletable(
    tx: Prisma.TransactionClient,
    userId: string,
    roles: readonly { role: string }[],
  ): Promise<void> {
    if (roles.some((r) => r.role === 'PLATFORM_STAFF' || r.role === 'PLATFORM_ADMIN')) {
      throw new DomainError('account.error.platform-role');
    }
    if ((await tx.vendor.count({ where: { ownerId: userId } })) > 0) {
      throw new DomainError('account.error.owns-vendor');
    }
    const pendingApplication = await tx.vendorApplication.count({
      where: { applicantId: userId, status: 'PENDING' },
    });
    if (pendingApplication > 0) throw new DomainError('account.error.pending-vendor-application');
    const [openSubOrders, pendingRefunds] = await Promise.all([
      tx.subOrder.count({
        where: { order: { customerId: userId }, status: { notIn: [...FINISHED_SUB_ORDER] } },
      }),
      tx.refund.count({
        where: {
          status: 'PENDING',
          OR: [{ subOrder: { order: { customerId: userId } } }, { order: { customerId: userId } }],
        },
      }),
    ]);
    if (openSubOrders > 0 || pendingRefunds > 0) {
      throw new DomainError('account.error.open-orders', {
        subOrders: openSubOrders,
        refunds: pendingRefunds,
      });
    }
  }

  private async withdrawConsent(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<void> {
    const [preferences, boughtFrom] = await Promise.all([
      tx.customerVendorPreference.findMany({ where: { userId }, select: { vendorId: true } }),
      tx.subOrder.findMany({
        where: { order: { customerId: userId } },
        select: { vendorId: true },
        distinct: ['vendorId'],
      }),
    ]);
    const vendorIds = [
      ...new Set([...preferences, ...boughtFrom].map((row) => row.vendorId)),
    ].sort();
    for (const vendorId of vendorIds) {
      const pref = await ensurePreference(tx, userId, vendorId, this.env.CRM_UNSUBSCRIBE_SECRET);
      await applyConsentChange(
        tx,
        pref,
        { marketingOptIn: false, serviceOptOut: true },
        'ACCOUNT_DELETION',
        now,
      );
    }
    await tx.crmMessage.updateMany({
      where: { userId, status: 'SCHEDULED' },
      data: { status: 'SKIPPED', skipReason: 'OPTED_OUT' },
    });
    await tx.zaloMessage.updateMany({
      where: { status: 'PENDING', subOrder: { order: { customerId: userId } } },
      data: { status: 'SKIPPED', skipReason: CUSTOMER_DELETED },
    });
  }

  private async erase(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<void> {
    await tx.address.deleteMany({ where: { userId } });
    await tx.oAuthIdentity.deleteMany({ where: { userId } });
    await tx.cart.deleteMany({ where: { userId } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.vendorCustomerNote.deleteMany({ where: { userId } });
    await tx.vendorCustomer.deleteMany({ where: { userId } });
    await tx.userRole.deleteMany({ where: { userId } });
    await tx.user.update({
      where: { id: userId },
      data: { email: null, name: '', avatarUrl: null, status: 'DELETED', deletedAt: now },
    });
  }
}
