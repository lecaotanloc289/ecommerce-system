import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import {
  PlatformSeasonalEventsController,
  SeasonalEventsPublicController,
} from './seasonal-events.controller';
import { SeasonalEventsService } from './seasonal-events.service';

/** Seasonal events: public read for the storefront + the platform console's per-event setting. */
@Module({
  imports: [AuthModule],
  controllers: [SeasonalEventsPublicController, PlatformSeasonalEventsController],
  providers: [SeasonalEventsService],
})
export class SeasonalEventsModule {}
