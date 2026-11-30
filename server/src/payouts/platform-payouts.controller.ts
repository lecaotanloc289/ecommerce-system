import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type {
  PlatformVendor,
  PlatformVendorBankAccountResponse,
  PlatformWithdrawal,
  PlatformWithdrawalPage,
  TaxWithholdingReport,
} from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { RateLimit } from '../common/rate-limit';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import { BankAccountsService } from './bank-accounts.service';
import {
  BankAccountVerifyDto,
  PayoutPlatformVendorDto,
  PlatformVendorBankAccountResponseDto,
  PlatformWithdrawalDto,
  PlatformWithdrawalListQueryDto,
  PlatformWithdrawalPageDto,
  TaxWithholdingReportDto,
  TaxWithholdingReportQueryDto,
  VendorParamsDto,
  VendorTaxpayerTypeUpdateDto,
  WithdrawalExportQueryDto,
  WithdrawalMarkPaidDto,
  WithdrawalParamsDto,
  WithdrawalRejectDto,
  WithdrawalTransferFailedDto,
} from './payouts.dto';
import { TaxWithholdingsService } from './tax-withholdings.service';
import { WithdrawalsService } from './withdrawals.service';

const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';
const CSV_RESPONSE = { description: 'CSV (UTF-8 with BOM)', schema: { type: 'string' } } as const;

/**
 * Platform side of payouts (T11.1): withdrawal queue + actions + transfer CSV, payout bank
 * account verification, taxpayer type, tax-withholding report. PLATFORM_ADMIN only (money moves
 * and full account numbers), re-checked in the DB by `PlatformRoleGuard` and inside each write.
 */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_ADMIN')
export class PlatformPayoutsController {
  constructor(
    private readonly withdrawals: WithdrawalsService,
    private readonly bankAccounts: BankAccountsService,
    private readonly tax: TaxWithholdingsService,
  ) {}

  @ApiOperation({ summary: 'Withdrawals, newest first; filter by `status`, `vendorId`' })
  @ZodResponse({ status: 200, description: 'One page', type: PlatformWithdrawalPageDto })
  @Get('withdrawals')
  list(@Query() query: PlatformWithdrawalListQueryDto): Promise<PlatformWithdrawalPage> {
    return this.withdrawals.list(query);
  }

  @ApiOperation({
    summary: 'CSV of withdrawals for the bank transfer batch (default status APPROVED)',
    description: 'Contains full account numbers; oldest first, at most 5000 rows.',
  })
  @ApiProduces('text/csv')
  @ApiOkResponse(CSV_RESPONSE)
  @Header('content-type', CSV_CONTENT_TYPE)
  @Header('content-disposition', 'attachment; filename="withdrawals.csv"')
  @Header('cache-control', 'no-store')
  @RateLimit('strict')
  @Get('withdrawals/export')
  export(@CurrentUser() user: AuthUser, @Query() query: WithdrawalExportQueryDto): Promise<string> {
    return this.withdrawals.exportCsv(user.id, query.status);
  }

  @ApiOperation({
    summary: 'Approve a REQUESTED withdrawal (then transfer it outside the platform)',
    description:
      'Not REQUESTED → 409 `withdrawal.error.invalid-status`; unknown → 404; a withdrawal of a ' +
      'shop you own or staff → 403.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The withdrawal', type: PlatformWithdrawalDto })
  @Post('withdrawals/:id/approve')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  approve(
    @CurrentUser() user: AuthUser,
    @Param() params: WithdrawalParamsDto,
  ): Promise<PlatformWithdrawal> {
    return this.withdrawals.approve(user.id, params.id);
  }

  @ApiOperation({
    summary: 'Reject a REQUESTED withdrawal (money back in the wallet)',
    description:
      'The shop owner is emailed the reason. Not REQUESTED → 409 (an APPROVED one may already ' +
      'have been transferred: reversing it could pay the shop twice — use transfer-failed).',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The withdrawal', type: PlatformWithdrawalDto })
  @Post('withdrawals/:id/reject')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  reject(
    @CurrentUser() user: AuthUser,
    @Param() params: WithdrawalParamsDto,
    @Body() body: WithdrawalRejectDto,
  ): Promise<PlatformWithdrawal> {
    return this.withdrawals.reject(user.id, params.id, body.reason);
  }

  @ApiOperation({
    summary: 'An APPROVED withdrawal whose bank transfer failed: money back in the wallet',
    description:
      'For a transfer that bounced, was refused or was never sent. `nothingTransferred: true` is ' +
      'required — reversing a transfer that reached the shop would pay it twice. Status becomes ' +
      'REJECTED (approval fields kept), the owner is emailed the reason and may request again. ' +
      'Not APPROVED → 409 `withdrawal.error.invalid-status`; unknown → 404; your own shop → 403.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The withdrawal', type: PlatformWithdrawalDto })
  @Post('withdrawals/:id/transfer-failed')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  transferFailed(
    @CurrentUser() user: AuthUser,
    @Param() params: WithdrawalParamsDto,
    @Body() body: WithdrawalTransferFailedDto,
  ): Promise<PlatformWithdrawal> {
    return this.withdrawals.transferFailed(user.id, params.id, body.reason);
  }

  @ApiOperation({
    summary: 'Mark an APPROVED withdrawal paid with the bank transfer reference',
    description: 'The money leaves the books (ledger WITHDRAWAL_PAID); the owner is emailed.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The withdrawal', type: PlatformWithdrawalDto })
  @Post('withdrawals/:id/mark-paid')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  markPaid(
    @CurrentUser() user: AuthUser,
    @Param() params: WithdrawalParamsDto,
    @Body() body: WithdrawalMarkPaidDto,
  ): Promise<PlatformWithdrawal> {
    return this.withdrawals.markPaid(user.id, params.id, body.transferReference);
  }

  @ApiOperation({ summary: "A shop's payout bank account with the full number (read is logged)" })
  @ZodResponse({
    status: 200,
    description: 'Bank account (null when none)',
    type: PlatformVendorBankAccountResponseDto,
  })
  @Get('vendors/:id/bank-account')
  bankAccount(
    @CurrentUser() user: AuthUser,
    @Param() params: VendorParamsDto,
  ): Promise<PlatformVendorBankAccountResponse> {
    return this.bankAccounts.getForPlatform(user.id, params.id);
  }

  @ApiOperation({
    summary: "Verify a shop's payout bank account",
    description:
      'Send the `updatedAt` you checked: a changed account → 409 ' +
      '`withdrawal.error.bank-account-changed`. No account → 404; your own shop → 403.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({
    status: 200,
    description: 'Bank account',
    type: PlatformVendorBankAccountResponseDto,
  })
  @Post('vendors/:id/bank-account/verify')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  verify(
    @CurrentUser() user: AuthUser,
    @Param() params: VendorParamsDto,
    @Body() body: BankAccountVerifyDto,
  ): Promise<PlatformVendorBankAccountResponse> {
    return this.bankAccounts.verify(user.id, params.id, body);
  }

  @ApiOperation({
    summary: "Set a shop's taxpayer type (HOUSEHOLD / INDIVIDUAL are withheld, COMPANY is not)",
    description:
      'Applies to payouts released from now on. A shop with no confirmed type (`taxpayerType` ' +
      'null: it predates tax withholding) has its payouts held until this is set. Your own shop → 403.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The vendor', type: PayoutPlatformVendorDto })
  @Put('vendors/:id/taxpayer-type')
  @Idempotent()
  @RateLimit('strict')
  setTaxpayerType(
    @CurrentUser() user: AuthUser,
    @Param() params: VendorParamsDto,
    @Body() body: VendorTaxpayerTypeUpdateDto,
  ): Promise<PlatformVendor> {
    return this.bankAccounts.setTaxpayerType(user.id, params.id, body.taxpayerType);
  }

  @ApiOperation({
    summary: 'Tax withheld at payout over a period, per shop (Vietnam days, inclusive)',
  })
  @ZodResponse({ status: 200, description: 'The report', type: TaxWithholdingReportDto })
  @Get('tax-withholdings')
  report(@Query() query: TaxWithholdingReportQueryDto): Promise<TaxWithholdingReport> {
    return this.tax.report(query);
  }

  @ApiOperation({ summary: 'The tax-withholding report as CSV' })
  @ApiProduces('text/csv')
  @ApiOkResponse(CSV_RESPONSE)
  @Header('content-type', CSV_CONTENT_TYPE)
  @Header('content-disposition', 'attachment; filename="tax-withholdings.csv"')
  @Header('cache-control', 'no-store')
  @Get('tax-withholdings/export')
  exportReport(
    @CurrentUser() user: AuthUser,
    @Query() query: TaxWithholdingReportQueryDto,
  ): Promise<string> {
    return this.tax.exportCsv(user.id, query);
  }
}
