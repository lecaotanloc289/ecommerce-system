import {
  NotificationAudienceQuerySchema,
  NotificationIdSchema,
  NotificationListQuerySchema,
  NotificationSchema,
  PageSchema,
  UnreadCountSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export class NotificationDto extends createZodDto(NotificationSchema) {}
export class NotificationPageDto extends createZodDto(PageSchema(NotificationSchema)) {}
export class NotificationPageQueryDto extends createZodDto(NotificationListQuerySchema) {}
export class NotificationAudienceQueryDto extends createZodDto(NotificationAudienceQuerySchema) {}
export class UnreadCountDto extends createZodDto(UnreadCountSchema) {}
export class NotificationParamsDto extends createZodDto(z.object({ id: NotificationIdSchema })) {}
