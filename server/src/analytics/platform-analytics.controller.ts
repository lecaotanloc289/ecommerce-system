import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  PlatformAnalyticsSummary,
  PlatformAnalyticsTimeseries,
  PlatformQueueCounts,
  PlatformTopCategories,
  PlatformTopVendors,
} from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BEARER_AUTH } from '../openapi/openapi';
import {
  AnalyticsQueryDto,
  AnalyticsTopQueryDto,
  PlatformAnalyticsSummaryDto,
  PlatformAnalyticsTimeseriesDto,
  PlatformQueueCountsDto,
  PlatformTopCategoriesDto,
  PlatformTopVendorsDto,
} from './analytics.dto';
import { PlatformAnalyticsService } from './platform-analytics.service';

const RANGE_DESCRIPTION =
  '`from` / `to` = Vietnam calendar days (YYYY-MM-DD, inclusive; default the last 30 days, at most ' +
  '366); `currency` defaults to the platform default. One currency per response — VND and USD are ' +
  'never added together.';

@ApiTags('platform-analytics')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/analytics')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
export class PlatformAnalyticsController {
  constructor(private readonly analytics: PlatformAnalyticsService) {}

  @ApiOperation({
    summary: 'GMV, orders, AOV, refunds, commission + ledger revenue, shops, new customers',
    description: RANGE_DESCRIPTION,
  })
  @ZodResponse({ status: 200, description: 'The summary', type: PlatformAnalyticsSummaryDto })
  @Get('summary')
  summary(@Query() query: AnalyticsQueryDto): Promise<PlatformAnalyticsSummary> {
    return this.analytics.summary(query);
  }

  @ApiOperation({
    summary: 'Daily GMV, orders, refunds and ledger revenue',
    description: RANGE_DESCRIPTION,
  })
  @ZodResponse({
    status: 200,
    description: 'One point per day',
    type: PlatformAnalyticsTimeseriesDto,
  })
  @Get('timeseries')
  timeseries(@Query() query: AnalyticsQueryDto): Promise<PlatformAnalyticsTimeseries> {
    return this.analytics.timeseries(query);
  }

  @ApiOperation({ summary: 'Shops ranked by GMV', description: RANGE_DESCRIPTION })
  @ZodResponse({ status: 200, description: 'The ranking', type: PlatformTopVendorsDto })
  @Get('top-vendors')
  topVendors(@Query() query: AnalyticsTopQueryDto): Promise<PlatformTopVendors> {
    return this.analytics.topVendors(query);
  }

  @ApiOperation({ summary: 'Categories ranked by item sales', description: RANGE_DESCRIPTION })
  @ZodResponse({ status: 200, description: 'The ranking', type: PlatformTopCategoriesDto })
  @Get('top-categories')
  topCategories(@Query() query: AnalyticsTopQueryDto): Promise<PlatformTopCategories> {
    return this.analytics.topCategories(query);
  }

  @ApiOperation({
    summary:
      'Exact counts of the staff work queues (applications, refunds pending / failed, open withdrawals — admin only, null for staff)',
  })
  @ZodResponse({ status: 200, description: 'The counts', type: PlatformQueueCountsDto })
  @Get('queues')
  queues(@CurrentUser() user: AuthUser): Promise<PlatformQueueCounts> {
    return this.analytics.queues(user);
  }
}
