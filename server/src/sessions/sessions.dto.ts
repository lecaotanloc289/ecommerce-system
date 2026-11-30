import {
  RevokeSessionsResultSchema,
  UserSessionListSchema,
  UserSessionParamsSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';

export class UserSessionListDto extends createZodDto(UserSessionListSchema) {}
export class UserSessionParamsDto extends createZodDto(UserSessionParamsSchema) {}
export class RevokeSessionsResultDto extends createZodDto(RevokeSessionsResultSchema) {}
