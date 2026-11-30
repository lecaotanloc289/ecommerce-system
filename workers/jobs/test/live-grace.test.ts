import { LiveEventSchema, LiveOutboxEventSchema } from '@repo/core';
import { FakeStreamProvider } from '@repo/streaming';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/env';
import { createHandlers } from '../src/handlers';
import { createLiveShopping } from '../src/live';
import { ENDED_SESSION_KEY_TTL_SECONDS, liveKeys } from '../src/live/events';
import {
  endIfStillDisconnected,
  graceJobId,
  type GraceDeps,
  type GraceJobData,
} from '../src/live/grace';
import {
  cappedExponentialBackoff,
  GRACE_JOB_OPTIONS,
  LIVE_DISCONNECT_GRACE_QUEUE,
} from '../src/live/grace-queue';
import { LiveGraceWorker } from '../src/live/grace-worker';
import { DEAD_LETTER_AT, OutboxDispatcher } from '../src/outbox/dispatcher';
import { COMMAND_TIMEOUT_MS, connectRedis } from '../src/redis';
import { eventRow, FakeMailer, insertEvent, prisma, silentLog } from './support/fixtures';
import {
  createSession,
  GRACE_SECONDS,
  liveSession,
  resetLiveDb,
  startRedis,
  subscribe,
} from './support/live';

let container: Awaited<ReturnType<typeof startRedis>>;
let bull: Redis;
let redis: Redis;
let graceQueue: Queue<GraceJobData>;
let deps: GraceDeps;
let owner: { userId: string; vendorId: string };

const secondsAgo = (s: number): Date => new Date(Date.now() - s * 1_000);
const job = (liveSessionId: string, disconnectedAt: Date): GraceJobData => ({
  liveSessionId,
  disconnectedAt: disconnectedAt.toISOString(),
});

beforeAll(async () => {
  container = await startRedis();
  bull = await connectRedis(container.url);
  redis = new Redis(container.url);
  graceQueue = new Queue<GraceJobData>(LIVE_DISCONNECT_GRACE_QUEUE, { connection: bull });
  deps = { redis, graceQueue, log: silentLog };
}, 120_000);

beforeEach(async () => {
  owner = await resetLiveDb();
  await redis.flushdb();
});

afterAll(async () => {
  await graceQueue.close();
  await bull.quit();
  await redis.quit();
  await prisma.$disconnect();
  await container.stop();
});

describe('disconnect grace job', () => {
  it('ends a session still disconnected past grace: ENDED + outbox + publish + 24 h TTLs', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS + 5);
    const id = await createSession(owner, {
      status: 'LIVE',
      liveInputId: 'input1',
      startedAt: secondsAgo(600),
      encoderConnectedAt: null,
      encoderDisconnectedAt: disconnectedAt,
      peakViewers: 10,
    });
    await redis.set(liveKeys.peak(id), '42');
    await redis.xadd(liveKeys.chat(id), '*', 'text', 'hi');
    await redis.zadd(liveKeys.viewers(id), Date.now(), 'conn-1');
    await redis.sadd(liveKeys.muted(id), 'u1');
    const sub = await subscribe(container.url, liveKeys.events(id));

    const outcome = await endIfStillDisconnected(deps, job(id, disconnectedAt));

    expect(outcome).toBe('ended');
    const session = await liveSession(id);
    expect(session).toMatchObject({
      status: 'ENDED',
      endReason: 'DISCONNECT_TIMEOUT',
      peakViewers: 42,
    });
    expect(session.endedAt).not.toBeNull();

    const outbox = await prisma.outboxEvent.findMany({ where: { aggregateId: id } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ aggregateType: 'LiveSession', processedAt: null });
    expect(
      LiveOutboxEventSchema.parse({ eventType: outbox[0]?.eventType, payload: outbox[0]?.payload }),
    ).toEqual({
      eventType: 'live_session.ended',
      payload: {
        liveSessionId: id,
        vendorId: owner.vendorId,
        liveInputId: 'input1',
        endReason: 'DISCONNECT_TIMEOUT',
      },
    });

    await vi.waitFor(() => {
      expect(sub.messages).toHaveLength(1);
    });
    expect(LiveEventSchema.parse(sub.messages[0])).toEqual({
      type: 'session.ended',
      sessionId: id,
      endedAt: session.endedAt?.toISOString(),
      endReason: 'DISCONNECT_TIMEOUT',
    });
    await sub.close();

    for (const key of [
      liveKeys.chat(id),
      liveKeys.viewers(id),
      liveKeys.peak(id),
      liveKeys.muted(id),
    ]) {
      const ttl = await redis.ttl(key);
      expect(ttl).toBeGreaterThan(ENDED_SESSION_KEY_TTL_SECONDS - 10);
      expect(ttl).toBeLessThanOrEqual(ENDED_SESSION_KEY_TTL_SECONDS);
    }
  });

  it('keeps the DB peak when Redis has no (or a lower) peak', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS + 1);
    const id = await createSession(owner, {
      status: 'LIVE',
      encoderDisconnectedAt: disconnectedAt,
      peakViewers: 7,
    });
    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt))).toBe('ended');
    expect((await liveSession(id)).peakViewers).toBe(7);
  });

  it('is idempotent: a repeated run re-publishes but writes no second outbox row', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS + 5);
    const id = await createSession(owner, {
      status: 'LIVE',
      encoderDisconnectedAt: disconnectedAt,
    });

    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt))).toBe('ended');
    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt))).toBe('replayed');
    expect(await prisma.outboxEvent.count({ where: { aggregateId: id } })).toBe(1);
  });

  it('reconnect inside grace keeps the session LIVE', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS + 5);
    const id = await createSession(owner, {
      status: 'LIVE',
      encoderDisconnectedAt: disconnectedAt,
      encoderConnectedAt: secondsAgo(GRACE_SECONDS - 30),
    });

    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt))).toBe('noop');

    const session = await liveSession(id);
    expect(session.status).toBe('LIVE');
    expect(session.endReason).toBeNull();
    expect(await prisma.outboxEvent.count()).toBe(0);
    expect(await graceQueue.count()).toBe(0);
  });

  it('disconnect → reconnect → disconnect: the first job does not end early, it defers to the second disconnect', async () => {
    const firstDisconnect = secondsAgo(GRACE_SECONDS + 5);
    const secondDisconnect = secondsAgo(10);
    const id = await createSession(owner, {
      status: 'LIVE',
      encoderConnectedAt: null,
      encoderDisconnectedAt: secondDisconnect,
    });

    expect(
      await endIfStillDisconnected(deps, job(id, firstDisconnect), graceJobId(id, firstDisconnect)),
    ).toBe('rescheduled');

    expect((await liveSession(id)).status).toBe('LIVE');
    expect(await prisma.outboxEvent.count()).toBe(0);
    // Same jobId the second disconnect's own outbox event schedules → they dedupe.
    const successor = await graceQueue.getJob(graceJobId(id, secondDisconnect));
    expect(successor?.data).toEqual(job(id, secondDisconnect));
    expect(successor?.opts.delay).toBeGreaterThan((GRACE_SECONDS - 12) * 1_000);
    expect(successor?.opts.delay).toBeLessThanOrEqual((GRACE_SECONDS - 10) * 1_000);
  });

  it('a job that fires before its own grace elapsed (clock skew) re-schedules under a new jobId', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS - 2);
    const id = await createSession(owner, {
      status: 'LIVE',
      encoderDisconnectedAt: disconnectedAt,
    });
    const ownId = graceJobId(id, disconnectedAt);

    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt), ownId)).toBe('rescheduled');

    const jobs = await graceQueue.getDelayed();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).not.toBe(ownId);
    expect(jobs[0]?.id?.startsWith(`${ownId}-`)).toBe(true);
    expect((await liveSession(id)).status).toBe('LIVE');
  });

  it('no-op for a session the vendor already ended', async () => {
    const disconnectedAt = secondsAgo(GRACE_SECONDS + 5);
    const id = await createSession(owner, {
      status: 'ENDED',
      endReason: 'VENDOR',
      endedAt: secondsAgo(1),
      encoderDisconnectedAt: disconnectedAt,
    });

    expect(await endIfStillDisconnected(deps, job(id, disconnectedAt))).toBe('noop');
    expect((await liveSession(id)).endReason).toBe('VENDOR');
    expect(await prisma.outboxEvent.count()).toBe(0);
  });
});

describe('grace queue (real BullMQ)', () => {
  it('retry policy: 15 attempts; capped exponential backoff 2 s → … → 10 min; age-only retention', () => {
    expect(GRACE_JOB_OPTIONS.attempts).toBe(15);
    expect(GRACE_JOB_OPTIONS.removeOnComplete).toEqual({ age: 86_400 });
    expect(GRACE_JOB_OPTIONS.removeOnFail).toEqual({ age: 7 * 86_400 });
    const delays = Array.from({ length: 14 }, (_, i) => cappedExponentialBackoff(i + 1));
    expect(delays.slice(0, 4)).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(delays[8]).toBe(512_000);
    expect(delays.slice(9)).toEqual(Array(5).fill(600_000));
  });

  it('malformed job data fails once (never retried)', async () => {
    const worker = new LiveGraceWorker(
      { worker: bull, producer: bull, publish: redis },
      silentLog,
      2,
    );
    worker.start();
    try {
      const added = await worker.queue.add(
        'disconnect-grace',
        { liveSessionId: 'not-a-ulid', disconnectedAt: 'yesterday' },
        { attempts: 5, backoff: { type: 'fixed', delay: 10 } },
      );
      const jobId = added.id ?? '';
      await vi.waitFor(
        async () => {
          expect(await worker.queue.getJobState(jobId)).toBe('failed');
        },
        { timeout: 10_000, interval: 50 },
      );
      expect((await worker.queue.getJob(jobId))?.attemptsMade).toBe(1);
    } finally {
      await worker.close();
    }
  });

  it('end to end: disconnect event → delayed job → session ENDED → input retired; close() is clean', async () => {
    const provider = new FakeStreamProvider();
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: container.url,
      CRM_UNSUBSCRIBE_SECRET: 'x'.repeat(32),
    });
    const live = createLiveShopping(env, bull, silentLog, provider);
    const dispatcher = new OutboxDispatcher(
      createHandlers({
        live: live.handlerDeps,
        mailer: new FakeMailer(),
        providers: {},
        webOrigin: 'http://localhost:3000',
        adminOrigin: 'http://localhost:5173',
        apiPublicUrl: 'http://localhost:3001',
      }),
      silentLog,
      { batchSize: 50, concurrency: 2, pollIntervalMs: 10 },
    );
    live.start();
    try {
      const disconnectedAt = secondsAgo(GRACE_SECONDS + 5);
      const id = await createSession(owner, {
        status: 'LIVE',
        encoderDisconnectedAt: disconnectedAt,
      });
      await insertEvent('live_session.provision_requested', { liveSessionId: id });
      await dispatcher.pollOnce();
      const { liveInputId } = await liveSession(id);
      expect(provider.inspectLiveInput(liveInputId ?? '')?.isRetired).toBe(false);

      // Grace already over → delay 0 → the worker ends the session and writes `live_session.ended`.
      await insertEvent('live_session.encoder_disconnected', job(id, disconnectedAt));
      await dispatcher.pollOnce();
      await vi.waitFor(
        async () => {
          expect((await liveSession(id)).status).toBe('ENDED');
        },
        { timeout: 10_000, interval: 50 },
      );

      // The grace job's own outbox row is handled by the same dispatcher → input retired.
      await vi.waitFor(
        async () => {
          await dispatcher.pollOnce();
          expect(provider.inspectLiveInput(liveInputId ?? '')?.isRetired).toBe(true);
        },
        { timeout: 10_000, interval: 100 },
      );
    } finally {
      await live.close();
      await live.close(); // idempotent
    }
  });

  it('Redis outage: the grace enqueue fails fast and the event is retried — the dispatcher is not stalled', async () => {
    const outage = await startRedis();
    let isStopped = false;
    const outageBull = await connectRedis(outage.url);
    outageBull.on('error', () => undefined);
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: outage.url,
      CRM_UNSUBSCRIBE_SECRET: 'x'.repeat(32),
    });
    const live = createLiveShopping(env, outageBull, silentLog, new FakeStreamProvider());
    const dispatcher = new OutboxDispatcher(
      createHandlers({
        live: live.handlerDeps,
        mailer: new FakeMailer(),
        providers: {},
        webOrigin: 'http://localhost:3000',
        adminOrigin: 'http://localhost:5173',
        apiPublicUrl: 'http://localhost:3001',
      }),
      silentLog,
      { batchSize: 50, concurrency: 2, pollIntervalMs: 10 },
    );
    try {
      await live.handlerDeps.graceQueue.waitUntilReady();
      const disconnectedAt = secondsAgo(5);
      const id = await createSession(owner, {
        status: 'LIVE',
        encoderDisconnectedAt: disconnectedAt,
      });
      const event = await insertEvent('live_session.encoder_disconnected', job(id, disconnectedAt));
      await outage.stop();
      isStopped = true;
      await vi.waitFor(() => {
        expect(outageBull.status).not.toBe('ready');
      });

      // On the BullMQ connection (its commands wait for Redis for ever) this poll never returned:
      // the handler runs inside the event's transaction and holds a dispatcher lane.
      await dispatcher.pollOnce();

      const row = await eventRow(event.id);
      expect(row.processedAt).toBeNull();
      expect(row.attempts).toBe(1);
      expect(row.nextAttemptAt).not.toEqual(DEAD_LETTER_AT);
      expect(row.lastError).toMatch(/enableOfflineQueue/);
    } finally {
      await live.close(); // does not wait for Redis either
      outageBull.disconnect();
      if (!isStopped) await outage.stop();
    }
  }, 20_000);

  it('Redis stall (connected, never answers): the grace enqueue times out, the event is retried, close() returns', async () => {
    const stalled = await startRedis();
    const stalledBull = await connectRedis(stalled.url);
    stalledBull.on('error', () => undefined);
    const admin = new Redis(stalled.url);
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: stalled.url,
      CRM_UNSUBSCRIBE_SECRET: 'x'.repeat(32),
    });
    const live = createLiveShopping(env, stalledBull, silentLog, new FakeStreamProvider());
    const dispatcher = new OutboxDispatcher(
      createHandlers({
        live: live.handlerDeps,
        mailer: new FakeMailer(),
        providers: {},
        webOrigin: 'http://localhost:3000',
        adminOrigin: 'http://localhost:5173',
        apiPublicUrl: 'http://localhost:3001',
      }),
      silentLog,
      { batchSize: 50, concurrency: 2, pollIntervalMs: 10 },
    );
    try {
      await live.handlerDeps.graceQueue.waitUntilReady();
      const disconnectedAt = secondsAgo(5);
      const id = await createSession(owner, {
        status: 'LIVE',
        encoderDisconnectedAt: disconnectedAt,
      });
      const event = await insertEvent('live_session.encoder_disconnected', job(id, disconnectedAt));
      // Every client's commands now wait unanswered on open connections (a stalled server).
      await admin.call('CLIENT', 'PAUSE', '60000', 'ALL');

      // Without a command timeout the enqueue never returns: the handler holds its transaction
      // and the dispatcher lane until the OS drops the socket.
      const startedAt = Date.now();
      await dispatcher.pollOnce();
      expect(Date.now() - startedAt).toBeLessThan(COMMAND_TIMEOUT_MS + 3_000);

      const row = await eventRow(event.id);
      expect(row.processedAt).toBeNull();
      expect(row.attempts).toBe(1);
      expect(row.nextAttemptAt).not.toEqual(DEAD_LETTER_AT);
      expect(row.lastError).toMatch(/timed out/i);

      // QUIT is not answered either: the connections are dropped after the timeout.
      const closingAt = Date.now();
      await live.close();
      expect(Date.now() - closingAt).toBeLessThan(COMMAND_TIMEOUT_MS + 3_000);
    } finally {
      await live.close();
      admin.disconnect();
      stalledBull.disconnect();
      await stalled.stop();
    }
  }, 30_000);
});
