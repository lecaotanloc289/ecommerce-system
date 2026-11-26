import { type ProductId, ProductIdSchema, type ProductStatus } from '@repo/core';
import type { StreamProvider } from '@repo/streaming';
import Redis from 'ioredis';
import { ulid } from 'ulid';
import { type AuthUser, AuthUserSchema } from '../../src/auth/auth.schemas';
import { LiveSessionService } from '../../src/live/live-session.service';
import {
  DEFAULT_LIVE_REALTIME_OPTIONS,
  LIVE_REALTIME_OPTIONS,
  type LiveRealtimeOptions,
} from '../../src/live/realtime/live-realtime.options';
import { STREAM_PROVIDER } from '../../src/live/stream-provider.provider';
import { makeProduct } from './factories';
import { createTestApp, type Db, type TestApp } from './test-app';

// Live-shopping helpers on top of the integration harness:
// `import { createLiveTestApp, liveSession } from '../support/live';`

export const NOTIFICATIONS_SECRET = 'notifications-secret-for-tests';
export const STREAM_SECRET = 'stream-webhook-secret-for-tests';

export interface LiveTestAppOptions {
  /** Faster realtime timers / lower caps for tests (defaults = production values). */
  realtime?: Partial<LiveRealtimeOptions>;
}

export interface LiveTestApp extends TestApp {
  /** The in-memory fake provider (`LIVE_STREAM_PROVIDER=fake`, the default outside production). */
  stream: StreamProvider;
  service: LiveSessionService;
}

/**
 * `createTestApp()` (the real AppModule, worker Postgres + Redis) with the Cloudflare webhook
 * secrets set and handles on the live services. The stream provider is the fake one built from
 * env; `/dev/live-sessions` is registered (`integration-env.ts` pins `LIVE_STREAM_PROVIDER=fake`).
 */
export async function createLiveTestApp(options: LiveTestAppOptions = {}): Promise<LiveTestApp> {
  const t = await createTestApp({
    env: {
      CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET: NOTIFICATIONS_SECRET,
      CLOUDFLARE_STREAM_WEBHOOK_SECRET: STREAM_SECRET,
    },
    overrides: [
      {
        provide: LIVE_REALTIME_OPTIONS,
        useValue: { ...DEFAULT_LIVE_REALTIME_OPTIONS, ...options.realtime },
      },
    ],
  });
  return {
    ...t,
    stream: t.app.get<StreamProvider>(STREAM_PROVIDER),
    service: t.app.get(LiveSessionService),
  };
}

// ------------------------------------------------------------------ fixtures

/** What `makeVendor()` returns, as far as the live helpers need it. */
export interface LiveVendor {
  vendor: { id: string };
  owner: { id: string };
}

/** The `req.user` of a vendor member, for calling `LiveSessionService` directly. */
export function vendorUser(userId: string, vendorId: string, role = 'VENDOR_OWNER'): AuthUser {
  return AuthUserSchema.parse({ id: userId, roles: [role], vendorId });
}

/** `makeProduct()` returning the branded id live inputs take. */
export async function makeLiveProduct(
  db: Db,
  vendorId: string,
  status: ProductStatus = 'ACTIVE',
): Promise<ProductId> {
  const product = await makeProduct(db, { vendorId, status });
  return ProductIdSchema.parse(product.id);
}

/** Simulates the outbox worker's provisioning step for a session. */
export async function provision(ctx: LiveTestApp, sessionId: string): Promise<string> {
  const { liveInputId } = await ctx.stream.createLiveInput({ liveSessionId: sessionId });
  await ctx.db.liveSession.update({ where: { id: sessionId }, data: { liveInputId } });
  return liveInputId;
}

/** A SCHEDULED session of the vendor (one product in the line-up). */
export async function scheduledSession(ctx: LiveTestApp, { vendor, owner }: LiveVendor) {
  const productId = await makeLiveProduct(ctx.db, vendor.id);
  const user = vendorUser(owner.id, vendor.id);
  const { session } = await ctx.service.create(user, ulid(), {
    title: 'Flash sale',
    scheduledAt: null,
    productIds: [productId],
  });
  return { sessionId: session.id, productId, owner: user };
}

/** A LIVE session: provisioned, encoder connected, went live. */
export async function liveSession(ctx: LiveTestApp, vendor: LiveVendor) {
  const scheduled = await scheduledSession(ctx, vendor);
  const liveInputId = await provision(ctx, scheduled.sessionId);
  await ctx.service.applyEncoderEvent({ liveInputId, isConnected: true, occurredAt: new Date() });
  await ctx.service.goLive(scheduled.owner, scheduled.sessionId);
  return scheduled;
}

export async function outboxEventTypes(ctx: LiveTestApp, sessionId: string): Promise<string[]> {
  const rows = await ctx.db.outboxEvent.findMany({
    where: { aggregateId: sessionId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { eventType: true },
  });
  return rows.map((row) => row.eventType);
}

/**
 * Collects every `live:*:events` message. Redis pub/sub ignores the DB index, so parallel
 * workers can see each other's events — always filter by session id.
 */
export async function captureLiveEvents(redisUrl: string) {
  const subscriber = new Redis(redisUrl);
  const events: { channel: string; event: { type: string; [key: string]: unknown } }[] = [];
  subscriber.on('pmessage', (_pattern: string, channel: string, message: string) => {
    // Other workers' tests may publish junk on purpose (pub/sub crosses DB indexes): skip it.
    try {
      events.push({ channel, event: JSON.parse(message) });
    } catch {
      // not JSON — not one of ours
    }
  });
  await subscriber.psubscribe('live:*:events');
  return {
    /** Events of one session, waiting briefly for in-flight deliveries. */
    async forSession(sessionId: string, settleMs = 100) {
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      return events.filter((e) => e.channel === `live:${sessionId}:events`).map((e) => e.event);
    },
    close: () => subscriber.quit(),
  };
}
