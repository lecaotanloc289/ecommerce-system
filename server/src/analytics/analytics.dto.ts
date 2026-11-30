import {
  AnalyticsQuerySchema,
  AnalyticsTopQuerySchema,
  PlatformAnalyticsSummarySchema,
  PlatformAnalyticsTimeseriesSchema,
  PlatformQueueCountsSchema,
  PlatformTopCategoriesSchema,
  PlatformTopVendorsSchema,
  VendorAnalyticsSummarySchema,
  VendorAnalyticsTimeseriesSchema,
  VendorSubOrderCountsSchema,
  VendorTopProductsSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';

/** DTOs of the analytics controllers (schemas live in `@repo/core/schemas/analytics`). */
export class AnalyticsQueryDto extends createZodDto(AnalyticsQuerySchema) {}
export class AnalyticsTopQueryDto extends createZodDto(AnalyticsTopQuerySchema) {}

export class PlatformAnalyticsSummaryDto extends createZodDto(PlatformAnalyticsSummarySchema) {}
export class PlatformAnalyticsTimeseriesDto extends createZodDto(
  PlatformAnalyticsTimeseriesSchema,
) {}
export class PlatformTopVendorsDto extends createZodDto(PlatformTopVendorsSchema) {}
export class PlatformTopCategoriesDto extends createZodDto(PlatformTopCategoriesSchema) {}
export class PlatformQueueCountsDto extends createZodDto(PlatformQueueCountsSchema) {}

export class VendorAnalyticsSummaryDto extends createZodDto(VendorAnalyticsSummarySchema) {}
export class VendorAnalyticsTimeseriesDto extends createZodDto(VendorAnalyticsTimeseriesSchema) {}
export class VendorTopProductsDto extends createZodDto(VendorTopProductsSchema) {}
export class VendorSubOrderCountsDto extends createZodDto(VendorSubOrderCountsSchema) {}
