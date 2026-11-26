import { createZodDto } from 'nestjs-zod';
import {
  SeasonalEventParamsSchema,
  SeasonalEventPublicListSchema,
  SeasonalEventSettingListSchema,
  SeasonalEventSettingSchema,
  SeasonalEventSettingUpdateSchema,
} from '@repo/core';

/** DTOs of the seasonal-event controllers (schemas live in `@repo/core/schemas/seasonal-event`). */
export class SeasonalEventPublicListDto extends createZodDto(SeasonalEventPublicListSchema) {}
export class SeasonalEventSettingListDto extends createZodDto(SeasonalEventSettingListSchema) {}
export class SeasonalEventSettingDto extends createZodDto(SeasonalEventSettingSchema) {}
export class SeasonalEventSettingUpdateDto extends createZodDto(SeasonalEventSettingUpdateSchema) {}
export class SeasonalEventParamsDto extends createZodDto(SeasonalEventParamsSchema) {}
