import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { DuplicatePaymentPage, Refund, RefundPage } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import { AuditAction } from '../audit/audit-action';
import type { AuditEntry } from '../audit/audit.service';
import { PendingAudit } from '../audit/pending-audit.decorator';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { RateLimit } from '../common/rate-limit';
import { BEARER_AUTH } from '../openapi/openapi';
import { DuplicateRefundsService } from './duplicate-refunds.service';
import {
  DuplicatePaymentListQueryDto,
  DuplicatePaymentPageDto,
  PaymentParamsDto,
  RefundCreateDto,
  RefundDto,
  RefundListQueryDto,
  RefundPageDto,
  RefundParamsDto,
  SubOrderParamsDto,
} from './refunds.dto';
import { RefundsService } from './refunds.service';

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description: 'Client-generated ULID; a retry with the same key replays the first response.',
} as const;

/**
 * Platform refunds: admin-initiated, a whole sub-order (roadmap D12) or a whole duplicate
 * payment (order-level, plan 2026-11-26 T8.4).
 */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
export class PlatformRefundsController {
  constructor(
    private readonly refunds: RefundsService,
    private readonly duplicates: DuplicateRefundsService,
  ) {}

  @ApiOperation({
    summary: 'Duplicate payments waiting for a refund, newest first',
    description:
      'CONFIRMED payments that are not the one the order was sold against (the customer paid ' +
      'twice), whose money is held in the order’s escrow and that have no refund yet. An entry ' +
      'leaves the list once `POST /v1/platform/payments/{id}/refund-duplicate` is called for it.',
  })
  @ZodResponse({ status: 200, description: 'One page', type: DuplicatePaymentPageDto })
  @Get('payments/duplicates')
  listDuplicates(@Query() query: DuplicatePaymentListQueryDto): Promise<DuplicatePaymentPage> {
    return this.duplicates.list(query);
  }

  @ApiOperation({
    summary: 'Refund a duplicate payment (admin)',
    description:
      'Order-level refund of the WHOLE payment: no sub-order, stock or order status changes. ' +
      'Escrow → customer in the ledger; the provider refund runs asynchronously (refund PENDING ' +
      'until the worker settles it; a FAILED one is retried with ' +
      '`POST /v1/platform/refunds/{id}/retry`). Payment not CONFIRMED, already refunded once, or ' +
      'not a duplicate (it is the payment of the sale, or its money is not held in escrow) → 409 ' +
      '`refund.error.not-refundable` (`reason`: `payment-not-confirmed` | ' +
      '`duplicate-refund-exists` | `not-duplicate`); unknown payment → 404 ' +
      '`common.error.not-found`; a payment of your own order → 403 `common.error.forbidden`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 201, description: 'The created order-level refund', type: RefundDto })
  @Post('payments/:id/refund-duplicate')
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  @RateLimit('strict')
  @AuditAction('refund.duplicate-payment', { targetType: 'payment', inTransaction: true })
  refundDuplicate(
    @CurrentUser() user: AuthUser,
    @Param() params: PaymentParamsDto,
    @Body() body: RefundCreateDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<Refund> {
    return this.duplicates.refundDuplicate(user.id, params.id, body, audit);
  }

  @ApiOperation({
    summary: 'Refund a whole sub-order (admin)',
    description:
      'Amount = what the customer paid for the sub-order. Sub-order → REFUNDED, stock returned ' +
      'when not yet shipped, escrow → customer in the ledger, order status re-derived; the ' +
      'provider refund runs asynchronously (refund PENDING until the worker settles it). ' +
      'Not PAID..DELIVERED, payout already released, no confirmed payment or a refund already ' +
      'exists → 409 `refund.error.not-refundable`; unknown sub-order → 404 ' +
      '`sub-order.error.not-found`; refunding your own order → 403 `common.error.forbidden`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 201, description: 'The created refund', type: RefundDto })
  @Post('sub-orders/:id/refund')
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  @RateLimit('strict')
  @AuditAction('refund.sub-order', { targetType: 'sub-order', inTransaction: true })
  refund(
    @CurrentUser() user: AuthUser,
    @Param() params: SubOrderParamsDto,
    @Body() body: RefundCreateDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<Refund> {
    return this.refunds.refundSubOrder(user.id, params.id, body, audit);
  }

  @ApiOperation({
    summary: 'Retry a FAILED provider refund (admin)',
    description:
      'Recovery path when the provider refused a refund: inserts a NEW PENDING refund (same ' +
      'amount, currency, payment and sub-order; reason references the failed one) and asks the ' +
      'worker to call the provider again. The ledger is not touched (the original refund already ' +
      'moved the money to the customer). Refund not FAILED, sub-order not REFUNDED (or CANCELLED ' +
      'for a late-payment refund), or another PENDING/SUCCEEDED refund exists → 409 ' +
      '`refund.error.not-refundable` (`reason`: `refund-not-failed` | `status` | ' +
      '`refund-exists`); unknown refund → 404 `common.error.not-found`; your own order → 403. ' +
      'An order-level refund (duplicate payment) is retried the same way; its 409 reasons are ' +
      '`refund-not-failed` | `payment-not-confirmed` | `duplicate-refund-exists`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 201, description: 'The new PENDING refund', type: RefundDto })
  @Post('refunds/:id/retry')
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  @RateLimit('strict')
  @AuditAction('refund.retry', { targetType: 'refund', inTransaction: true })
  retry(
    @CurrentUser() user: AuthUser,
    @Param() params: RefundParamsDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<Refund> {
    return this.refunds.retryRefund(user.id, params.id, audit);
  }

  @ApiOperation({ summary: 'Refunds, newest first, optional `status` filter' })
  @ZodResponse({ status: 200, description: 'One page', type: RefundPageDto })
  @Get('refunds')
  list(@Query() query: RefundListQueryDto): Promise<RefundPage> {
    return this.refunds.list(query);
  }
}
