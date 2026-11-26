import {
  NotificationSchema,
  PageSchema,
  UnreadCountSchema,
  VendorPreferenceSchema,
  type Notification,
  type Unsubscribe,
  type UpdateVendorPreference,
  type VendorPreference,
} from '@repo/core';
import { browserApi } from './browser';
import { ApiError, errorCodeOf, errorParamsOf, parseResult } from './errors';

/**
 * Customer CRM calls (server `src/notifications/`, `src/crm-consent/`): in-app notifications,
 * per-shop message preferences and the public unsubscribe. Every reply is parsed through its
 * `@repo/core` schema; a non-2xx throws `ApiError`.
 */
const NotificationPageSchema = PageSchema(NotificationSchema);
export type NotificationPage = ReturnType<typeof NotificationPageSchema.parse>;

const VendorPreferenceListSchema = VendorPreferenceSchema.array();

function expectOk(result: { error?: unknown; response: Response }): void {
  if (!result.response.ok) {
    throw new ApiError(
      result.response.status,
      errorCodeOf(result.error),
      errorParamsOf(result.error),
    );
  }
}

/** One page of the user's notifications, newest first (`cursor` = previous `nextCursor`). */
export async function fetchNotifications(cursor?: string): Promise<NotificationPage> {
  return parseResult(
    await browserApi().GET('/v1/me/notifications', {
      params: { query: cursor ? { cursor } : {} },
    }),
    NotificationPageSchema,
  );
}

export async function fetchUnreadCount(): Promise<number> {
  const reply = parseResult(
    await browserApi().GET('/v1/me/notifications/unread-count'),
    UnreadCountSchema,
  );
  return reply.count;
}

/** Idempotent on the server (keeps the first `readAt`). */
export async function markNotificationRead(id: string): Promise<Notification> {
  return parseResult(
    await browserApi().POST('/v1/me/notifications/{id}/read', { params: { path: { id } } }),
    NotificationSchema,
  );
}

export async function markAllNotificationsRead(): Promise<void> {
  expectOk(await browserApi().POST('/v1/me/notifications/read-all'));
}

export async function fetchVendorPreferences(): Promise<VendorPreference[]> {
  return parseResult(
    await browserApi().GET('/v1/me/vendor-preferences'),
    VendorPreferenceListSchema,
  );
}

/** `key` = the `Idempotency-Key` of this one toggle (a retry of it replays the first result). */
export async function updateVendorPreference(
  vendorId: string,
  body: UpdateVendorPreference,
  key: string,
): Promise<VendorPreference> {
  return parseResult(
    await browserApi().PUT('/v1/me/vendor-preferences/{vendorId}', {
      params: { path: { vendorId } },
      body: {
        ...(body.marketingOptIn !== undefined ? { marketingOptIn: body.marketingOptIn } : {}),
        ...(body.serviceOptOut !== undefined ? { serviceOptOut: body.serviceOptOut } : {}),
      },
      headers: { 'Idempotency-Key': key },
    }),
    VendorPreferenceSchema,
  );
}

/** Public (no sign-in). Unknown token → `ApiError` 404 `crm.error.unsubscribe-invalid`. */
export async function unsubscribe(body: Unsubscribe): Promise<void> {
  expectOk(await browserApi().POST('/v1/crm/unsubscribe', { body }));
}
