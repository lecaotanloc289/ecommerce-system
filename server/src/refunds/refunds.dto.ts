import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  DuplicatePaymentListQuerySchema,
  DuplicatePaymentPageSchema,
  PaymentIdSchema,
  RefundCreateSchema,
  RefundIdSchema,
  RefundListQuerySchema,
  RefundPageSchema,
  RefundSchema,
  SubOrderIdSchema,
} from '@repo/core';

/** OpenAPI/request/response DTOs for the platform refunds controller (schemas in `@repo/core`). */
export class RefundCreateDto extends createZodDto(RefundCreateSchema) {}
export class RefundDto extends createZodDto(RefundSchema) {}
export class RefundListQueryDto extends createZodDto(RefundListQuerySchema) {}
export class RefundPageDto extends createZodDto(RefundPageSchema) {}
export class SubOrderParamsDto extends createZodDto(z.object({ id: SubOrderIdSchema })) {}
export class RefundParamsDto extends createZodDto(z.object({ id: RefundIdSchema })) {}
export class PaymentParamsDto extends createZodDto(z.object({ id: PaymentIdSchema })) {}
export class DuplicatePaymentListQueryDto extends createZodDto(DuplicatePaymentListQuerySchema) {}
export class DuplicatePaymentPageDto extends createZodDto(DuplicatePaymentPageSchema) {}
