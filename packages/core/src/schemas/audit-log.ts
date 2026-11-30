import { z } from 'zod';
import { RoleSchema } from '../enums';
import { AuditLogIdSchema, UserIdSchema, VendorIdSchema } from '../ids';
import { PageQuerySchema, PageSchema } from './common';
import { IsoDateTimeSchema } from './datetime';

/**
 * Append-only audit log (decision G10). Rows are written by the API (an interceptor on every
 * successful mutation under `/v1/platform/*` and `/v1/vendor/*`, plus explicit security events)
 * and are never edited or deleted through the API.
 */
export const AUDIT_ACTION_MAX_LENGTH = 120;
export const AUDIT_TARGET_MAX_LENGTH = 64;

/** Text filter: trimmed, blank = absent. */
const filterText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v === '' ? undefined : v));

/** Request datetimes accept an offset (`2026-11-30T00:00:00+07:00`). */
const DateTimeInputSchema = z.iso.datetime({ offset: true });

export const AuditLogSchema = z.object({
  id: AuditLogIdSchema,
  actorId: UserIdSchema.nullable(),
  actorName: z.string().nullable(),
  /** Platform console only; always null in a shop's own log. */
  actorEmail: z.string().nullable(),
  /** Roles the actor's access token carried. */
  actorRoles: z.array(RoleSchema),
  vendorId: VendorIdSchema.nullable(),
  /** `@AuditAction()` name (`vendor.suspend`) or the derived fallback (`platform.settings:patch`). */
  action: z.string().max(AUDIT_ACTION_MAX_LENGTH),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  requestId: z.string().nullable(),
  /** Client IP; platform console only (null in a shop's own log). */
  ip: z.string().nullable(),
  /** Method, route, params and the redacted request body. */
  metadata: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTimeSchema,
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const AuditLogPageSchema = PageSchema(AuditLogSchema);
export type AuditLogPage = z.infer<typeof AuditLogPageSchema>;

const fromBeforeTo = (q: { from?: string | undefined; to?: string | undefined }) =>
  q.from === undefined || q.to === undefined || Date.parse(q.from) <= Date.parse(q.to);

const vendorAuditFilters = {
  actorId: UserIdSchema.optional(),
  /** Prefix match: `platform.vendors` finds every action that starts with it. */
  action: filterText(AUDIT_ACTION_MAX_LENGTH),
  from: DateTimeInputSchema.optional(),
  to: DateTimeInputSchema.optional(),
};

/** `GET /v1/vendor/audit-logs` (owner, own shop only). */
export const VendorAuditLogListQuerySchema = PageQuerySchema.extend(vendorAuditFilters).refine(
  fromBeforeTo,
  { message: '`from` must not be after `to`', path: ['from'] },
);
export type VendorAuditLogListQuery = z.infer<typeof VendorAuditLogListQuerySchema>;

/** `GET /v1/platform/audit-logs` (PLATFORM_ADMIN). */
export const AuditLogListQuerySchema = PageQuerySchema.extend({
  ...vendorAuditFilters,
  vendorId: VendorIdSchema.optional(),
  targetType: filterText(AUDIT_TARGET_MAX_LENGTH),
  targetId: filterText(AUDIT_TARGET_MAX_LENGTH),
}).refine(fromBeforeTo, { message: '`from` must not be after `to`', path: ['from'] });
export type AuditLogListQuery = z.infer<typeof AuditLogListQuerySchema>;
