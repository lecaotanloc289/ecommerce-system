import {
  AuditLogListQuerySchema,
  AuditLogPageSchema,
  VendorAuditLogListQuerySchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';

/** DTOs of the audit-log lists (schemas live in `@repo/core/schemas/audit-log`). */
export class AuditLogListQueryDto extends createZodDto(AuditLogListQuerySchema) {}
export class VendorAuditLogListQueryDto extends createZodDto(VendorAuditLogListQuerySchema) {}
export class AuditLogPageDto extends createZodDto(AuditLogPageSchema) {}
