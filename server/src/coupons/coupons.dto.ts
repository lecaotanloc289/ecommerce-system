import {
  CouponAdminPageSchema,
  CouponAdminSchema,
  CouponDetailSchema,
  CouponIdSchema,
  CouponInputSchema,
  CouponListQuerySchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/**
 * DTOs of the coupon controllers (schemas live in `@repo/core/schemas/coupon`). `CouponAdmin` and
 * `CouponInput` are unions on `discountType`, which a class cannot extend: they are DTO values
 * instead — the body is validated by an explicit `ZodValidationPipe(CouponInputDto)` (the global
 * pipe only sees DTO classes) and documented with `@ApiBody`.
 */
export const CouponAdminDto = named(createZodDto(CouponAdminSchema), 'CouponAdminDto');
export class CouponAdminPageDto extends createZodDto(CouponAdminPageSchema) {}
export class CouponDetailDto extends createZodDto(CouponDetailSchema) {}
export const CouponInputDto = named(createZodDto(CouponInputSchema), 'CouponInputDto');
export class CouponListQueryDto extends createZodDto(CouponListQuerySchema) {}
export class CouponParamsDto extends createZodDto(z.object({ id: CouponIdSchema })) {}

/**
 * OpenAPI component names come from the DTO class name; a DTO value keeps the library's generic
 * `AugmentedZodDto`, so set it the way nestjs-zod names its own `_Output` classes.
 */
function named<T extends object>(dto: T, name: string): T {
  Object.defineProperty(dto, 'name', { value: name });
  return dto;
}
