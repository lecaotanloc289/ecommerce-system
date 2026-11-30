import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { AnalyticsCache } from './analytics-cache';
import { AnalyticsRepository } from './analytics.repository';
import { PlatformAnalyticsController } from './platform-analytics.controller';
import { PlatformAnalyticsService } from './platform-analytics.service';
import { VendorAnalyticsController } from './vendor-analytics.controller';
import { VendorAnalyticsService } from './vendor-analytics.service';

/** Reports + work-queue counts for the platform console and the vendor portal (G11, T11.6). */
@Module({
  imports: [AuthModule],
  controllers: [PlatformAnalyticsController, VendorAnalyticsController],
  providers: [
    AnalyticsRepository,
    AnalyticsCache,
    PlatformAnalyticsService,
    VendorAnalyticsService,
    VendorMembershipGuard,
  ],
})
export class AnalyticsModule {}
