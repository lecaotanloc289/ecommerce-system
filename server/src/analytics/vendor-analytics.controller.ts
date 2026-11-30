import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  VendorAnalyticsSummary,
  VendorAnalyticsTimeseries,
  VendorSubOrderCounts,
  VendorTopProducts,
} from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BEARER_AUTH } from '../openapi/openapi';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { requireVendorId } from '../vendor/vendor-scope';
import {
  AnalyticsQueryDto,
  AnalyticsTopQueryDto,
  VendorAnalyticsSummaryDto,
  VendorAnalyticsTimeseriesDto,
  VendorSubOrderCountsDto,
  VendorTopProductsDto,
} from './analytics.dto';
import { VendorAnalyticsService } from './vendor-analytics.service';

const RANGE_DESCRIPTION =
  '`from` / `to` = Vietnam calendar days (YYYY-MM-DD, inclusive; default the last 30 days, at most ' +
  '366); `currency` defaults to the shop currency (its wallet currency).';

/** The signed-in vendor's reports (vendor from the JWT). Owner and staff; wallet figures owner only. */
@ApiTags('vendor-analytics')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor')
@UseGuards(JwtAuthGuard, RolesGuard, VendorMembershipGuard)
@Roles('VENDOR_OWNER', 'VENDOR_STAFF')
export class VendorAnalyticsController {
  constructor(private readonly analytics: VendorAnalyticsService) {}

  @ApiOperation({
    summary: 'Sales, orders, AOV, units, customers, refunds; earnings (owner only, null for staff)',
    description: RANGE_DESCRIPTION,
  })
  @ZodResponse({ status: 200, description: 'The summary', type: VendorAnalyticsSummaryDto })
  @Get('analytics/summary')
  summary(
    @CurrentUser() user: AuthUser,
    @Query() query: AnalyticsQueryDto,
  ): Promise<VendorAnalyticsSummary> {
    return this.analytics.summary(user.id, requireVendorId(user), query);
  }

  @ApiOperation({ summary: 'Daily sales, orders and refunds', description: RANGE_DESCRIPTION })
  @ZodResponse({
    status: 200,
    description: 'One point per day',
    type: VendorAnalyticsTimeseriesDto,
  })
  @Get('analytics/timeseries')
  timeseries(
    @CurrentUser() user: AuthUser,
    @Query() query: AnalyticsQueryDto,
  ): Promise<VendorAnalyticsTimeseries> {
    return this.analytics.timeseries(requireVendorId(user), query);
  }

  @ApiOperation({ summary: 'Own products ranked by item sales', description: RANGE_DESCRIPTION })
  @ZodResponse({ status: 200, description: 'The ranking', type: VendorTopProductsDto })
  @Get('analytics/top-products')
  topProducts(
    @CurrentUser() user: AuthUser,
    @Query() query: AnalyticsTopQueryDto,
  ): Promise<VendorTopProducts> {
    return this.analytics.topProducts(requireVendorId(user), query);
  }

  @ApiOperation({ summary: 'Exact number of own paid sub-orders per status' })
  @ZodResponse({ status: 200, description: 'One count per status', type: VendorSubOrderCountsDto })
  @Get('sub-orders/counts')
  subOrderCounts(@CurrentUser() user: AuthUser): Promise<VendorSubOrderCounts> {
    return this.analytics.subOrderCounts(requireVendorId(user));
  }
}
