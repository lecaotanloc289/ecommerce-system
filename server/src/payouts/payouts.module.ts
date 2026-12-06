import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { BankAccountsService } from './bank-accounts.service';
import { PlatformPayoutsController } from './platform-payouts.controller';
import { TaxWithholdingsService } from './tax-withholdings.service';
import { VendorPayoutsController } from './vendor-payouts.controller';
import { WithdrawalsService } from './withdrawals.service';

/** Vendor withdrawals + payout bank accounts + tax-withholding report (plan 2026-11-30 T11.1). */
@Module({
  imports: [AuthModule],
  controllers: [VendorPayoutsController, PlatformPayoutsController],
  providers: [
    BankAccountsService,
    WithdrawalsService,
    TaxWithholdingsService,
    VendorMembershipGuard,
  ],
})
export class PayoutsModule {}
