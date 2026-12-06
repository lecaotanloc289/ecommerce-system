import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { CouponsService } from './coupons.service';
import { PlatformCouponsController } from './platform-coupons.controller';
import { VendorCouponsController } from './vendor-coupons.controller';

/** Coupon management: platform console (`/v1/platform/coupons`) + vendor portal (`/v1/vendor/coupons`). */
@Module({
  imports: [AuthModule],
  controllers: [PlatformCouponsController, VendorCouponsController],
  providers: [CouponsService, VendorMembershipGuard],
})
export class CouponsModule {}
