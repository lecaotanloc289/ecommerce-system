import {
  MfaChallengeSchema,
  MfaEnrollmentResultSchema,
  MfaEnrollmentSchema,
  MfaRecoveryCodesSchema,
  MfaResetResultSchema,
  MfaResetSchema,
  MfaStatusSchema,
  MfaTotpBodySchema,
  UserIdSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** DTOs of the admin 2FA endpoints (schemas live in `@repo/core/schemas/mfa`). */
export class MfaStatusDto extends createZodDto(MfaStatusSchema) {}
export class MfaEnrollmentDto extends createZodDto(MfaEnrollmentSchema) {}
export class MfaTotpBodyDto extends createZodDto(MfaTotpBodySchema) {}
export class MfaChallengeDto extends createZodDto(MfaChallengeSchema) {}
export class MfaEnrollmentResultDto extends createZodDto(MfaEnrollmentResultSchema) {}
export class MfaRecoveryCodesDto extends createZodDto(MfaRecoveryCodesSchema) {}
export class MfaResetDto extends createZodDto(MfaResetSchema) {}
export class MfaResetResultDto extends createZodDto(MfaResetResultSchema) {}
export class MfaUserParamsDto extends createZodDto(z.object({ id: UserIdSchema })) {}
