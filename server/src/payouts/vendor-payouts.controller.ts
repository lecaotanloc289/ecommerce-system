import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { VendorBankAccountResponse, VendorWithdrawal, VendorWithdrawalPage } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { RateLimit } from '../common/rate-limit';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { requireVendorId } from '../vendor/vendor-scope';
import { BankAccountsService } from './bank-accounts.service';
import {
  VendorBankAccountResponseDto,
  VendorBankAccountUpsertDto,
  VendorWithdrawalDto,
  VendorWithdrawalListQueryDto,
  VendorWithdrawalPageDto,
  WithdrawalCreateDto,
  WithdrawalParamsDto,
} from './payouts.dto';
import { WithdrawalsService } from './withdrawals.service';

/**
 * The shop's payout bank account and withdrawals (T11.1, G3) — owner only: staff have no payout
 * access (`@Roles`, plus a DB re-check of the owner role on this vendor in every service call).
 */
@ApiTags('vendor-payouts')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor')
@UseGuards(JwtAuthGuard, RolesGuard, VendorMembershipGuard)
@Roles('VENDOR_OWNER')
export class VendorPayoutsController {
  constructor(
    private readonly bankAccounts: BankAccountsService,
    private readonly withdrawals: WithdrawalsService,
  ) {}

  @ApiOperation({ summary: 'The payout bank account (number masked); null until entered' })
  @ZodResponse({ status: 200, description: 'Bank account', type: VendorBankAccountResponseDto })
  @Get('bank-account')
  bankAccount(@CurrentUser() user: AuthUser): Promise<VendorBankAccountResponse> {
    return this.bankAccounts.getOwn(user.id, requireVendorId(user));
  }

  @ApiOperation({
    summary: 'Enter or change the payout bank account',
    description:
      'Any change clears the verification: withdrawals need the platform to verify it again. ' +
      'Saving the same details keeps it verified.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'Bank account', type: VendorBankAccountResponseDto })
  @Put('bank-account')
  @Idempotent()
  @RateLimit('strict')
  saveBankAccount(
    @CurrentUser() user: AuthUser,
    @Body() body: VendorBankAccountUpsertDto,
  ): Promise<VendorBankAccountResponse> {
    return this.bankAccounts.upsertOwn(user.id, requireVendorId(user), body);
  }

  @ApiOperation({ summary: 'Own withdrawals, newest first (cursor pagination, optional status)' })
  @ZodResponse({ status: 200, description: 'One page', type: VendorWithdrawalPageDto })
  @Get('withdrawals')
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: VendorWithdrawalListQueryDto,
  ): Promise<VendorWithdrawalPage> {
    return this.withdrawals.listOwn(user.id, requireVendorId(user), query);
  }

  @ApiOperation({
    summary: 'Request a withdrawal of wallet money to the verified bank account',
    description:
      'The amount leaves the wallet at once and comes back if the platform rejects it or you ' +
      'cancel it. One open request at a time (409 `withdrawal.error.open-request-exists`); ' +
      'amount ≤ balance (409 `withdrawal.error.insufficient-balance`), ≥ the platform minimum ' +
      '(422 `withdrawal.error.below-minimum`), in the wallet currency (422); bank account missing ' +
      '/ not verified → 409 `withdrawal.error.bank-account-missing` / `…-not-verified`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 201, description: 'The REQUESTED withdrawal', type: VendorWithdrawalDto })
  @Post('withdrawals')
  @Idempotent()
  @RateLimit('strict')
  request(
    @CurrentUser() user: AuthUser,
    @Body() body: WithdrawalCreateDto,
  ): Promise<VendorWithdrawal> {
    return this.withdrawals.request(user.id, requireVendorId(user), body);
  }

  @ApiOperation({
    summary: 'Cancel a REQUESTED withdrawal (money back in the wallet)',
    description: 'Not REQUESTED → 409 `withdrawal.error.invalid-status`; another shop → 404.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The CANCELLED withdrawal', type: VendorWithdrawalDto })
  @Post('withdrawals/:id/cancel')
  @HttpCode(200)
  @Idempotent()
  @RateLimit('strict')
  cancel(
    @CurrentUser() user: AuthUser,
    @Param() params: WithdrawalParamsDto,
  ): Promise<VendorWithdrawal> {
    return this.withdrawals.cancel(user.id, requireVendorId(user), params.id);
  }
}
