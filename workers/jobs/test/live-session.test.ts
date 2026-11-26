import { LIVE_OUTBOX_EVENT_TYPES, LiveEventSchema } from '@repo/core';
import { FakeStreamProvider, StreamProviderError } from '@repo/streaming';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandlers } from '../src/handlers';
import { liveSessionHandlers } from '../src/handlers/live-session';
import { LiveEventValidationError, liveKeys, publishLiveEvent } from '../src/live/events';
import { graceJobId, type GraceJobData } from '../src/live/grace';
import { LIVE_DISCONNECT_GRACE_QUEUE } from '../src/live/grace-queue';
import { DEAD_LETTER_AT, OutboxDispatcher, type DispatcherOptions } from '../src/outbox/dispatcher';
import { PermanentError } from '../src/outbox/errors';
import { connectRedis } from '../src/redis';
import { eventRow, FakeMailer, insertEvent, prisma, silentLog } from './support/fixtures';
import {
  createSession,
  GRACE_SECONDS,
  liveSession,
  resetLiveDb,
  startRedis,
  subscribe,
} from './support/live';

type EventPayload = Parameters<typeof insertEvent>[1];

let container: Awaited<ReturnType<typeof startRedis>>;
let bull: Redis;
let redis: Redis;
let graceQueue: Queue<GraceJobData>;
let provider: FakeStreamProvider;
let owner: { userId: string; vendorId: string };

/** A dispatcher holding only the live handlers; a failed event is due again at once. */
function dispatcher(
  streamProvider: FakeStreamProvider = provider,
  options: Partial<DispatcherOptions> = {},
): OutboxDispatcher {
  return new OutboxDispatcher(
    liveSessionHandlers({ redis, streamProvider, graceQueue }),
    silentLog,
    { batchSize: 50, concurrency: 2, pollIntervalMs: 10, backoff: () => 0, ...options },
  );
}

/** Inserts one live event, runs one poll and returns the outbox row afterwards. */
async function handle(
  eventType: (typeof LIVE_OUTBOX_EVENT_TYPES)[number],
  payload: EventPayload,
  streamProvider: FakeStreamProvider = provider,
) {
  const event = await insertEvent(eventType, payload);
  await dispatcher(streamProvider).pollOnce();
  return eventRow(event.id);
}

/** Fake provider that runs `during` between creating the input and returning (a racing writer). */
class RacingProvider extends FakeStreamProvider {
  constructor(private readonly during: (liveInputId: string) => Promise<void>) {
    super();
  }
  override async createLiveInput(input: { liveSessionId: string }) {
    const created = await super.createLiveInput(input);
    await this.during(created.liveInputId);
    return created;
  }
}

/** Racing provider whose first `failRetires` retire calls fail with a retryable error. */
class FlakyRetireProvider extends RacingProvider {
  creates = 0;
  constructor(
    during: (liveInputId: string) => Promise<void>,
    private failRetires: number,
  ) {
    super(during);
  }
  override async createLiveInput(input: { liveSessionId: string }) {
    this.creates += 1;
    return super.createLiveInput(input);
  }
  override async retireLiveInput(liveInputId: string): Promise<void> {
    if (this.failRetires > 0) {
      this.failRetires -= 1;
      throw new StreamProviderError('Fake retire failed: HTTP 503', {
        status: 503,
        retryable: true,
      });
    }
    return super.retireLiveInput(liveInputId);
  }
}

/** Counts provider-side input creations. */
class CountingProvider extends FakeStreamProvider {
  creates = 0;
  override async createLiveInput(input: { liveSessionId: string }) {
    this.creates += 1;
    return super.createLiveInput(input);
  }
}

/** Provider whose createLiveInput always fails with the given error. */
class FailingProvider extends FakeStreamProvider {
  calls = 0;
  constructor(private readonly error: Error) {
    super();
  }
  override createLiveInput(): Promise<{ liveInputId: string }> {
    this.calls += 1;
    return Promise.reject(this.error);
  }
}

/** The fake derives the input id from the session id, so asking again returns the same id. */
async function inputIdOf(liveSessionId: string): Promise<string> {
  return (await new FakeStreamProvider().createLiveInput({ liveSessionId })).liveInputId;
}

beforeAll(async () => {
  container = await startRedis();
  bull = await connectRedis(container.url);
  redis = new Redis(container.url);
  graceQueue = new Queue<GraceJobData>(LIVE_DISCONNECT_GRACE_QUEUE, { connection: bull });
}, 120_000);

beforeEach(async () => {
  owner = await resetLiveDb();
  await redis.flushdb();
  provider = new FakeStreamProvider();
});

afterAll(async () => {
  await graceQueue.close();
  await bull.quit();
  await redis.quit();
  await prisma.$disconnect();
  await container.stop();
});

describe('handler table', () => {
  it('claims every live_session.* type once the live deps are wired, none without them', () => {
    const base = {
      mailer: new FakeMailer(),
      providers: {},
      webOrigin: 'http://localhost:3000',
      adminOrigin: 'http://localhost:5173',
      apiPublicUrl: 'http://localhost:3001',
    };
    const wired = Object.keys(
      createHandlers({ ...base, live: { redis, streamProvider: provider, graceQueue } }),
    );
    expect(wired).toEqual(expect.arrayContaining([...LIVE_OUTBOX_EVENT_TYPES]));
    expect(Object.keys(createHandlers(base)).filter((type) => type.startsWith('live_'))).toEqual(
      [],
    );
  });
});

describe('live_session.provision_requested', () => {
  it('creates the live input, stores it and publishes session.provisioned', async () => {
    const id = await createSession(owner);
    const sub = await subscribe(container.url, liveKeys.events(id));

    const row = await handle('live_session.provision_requested', { liveSessionId: id });

    expect(row.processedAt).not.toBeNull();
    const session = await liveSession(id);
    expect(session.liveInputId).not.toBeNull();
    expect(provider.inspectLiveInput(session.liveInputId ?? '')).toEqual({
      liveSessionId: id,
      isRetired: false,
    });
    await vi.waitFor(() => {
      expect(sub.messages).toHaveLength(1);
    });
    expect(LiveEventSchema.parse(sub.messages[0])).toEqual({
      type: 'session.provisioned',
      sessionId: id,
    });
    await sub.close();
  });

  it('replay with an input already stored creates nothing new and re-publishes', async () => {
    const id = await createSession(owner, { liveInputId: 'existinginput1' });
    const sub = await subscribe(container.url, liveKeys.events(id));
    const counting = new CountingProvider();

    const row = await handle('live_session.provision_requested', { liveSessionId: id }, counting);

    expect(row.processedAt).not.toBeNull();
    expect(counting.creates).toBe(0);
    expect((await liveSession(id)).liveInputId).toBe('existinginput1');
    await vi.waitFor(() => {
      expect(sub.messages).toHaveLength(1);
    });
    await sub.close();
  });

  it('skips a session that was cancelled before provisioning', async () => {
    const id = await createSession(owner, { status: 'CANCELLED' });
    const counting = new CountingProvider();

    const row = await handle('live_session.provision_requested', { liveSessionId: id }, counting);

    expect(row.processedAt).not.toBeNull();
    expect((await liveSession(id)).liveInputId).toBeNull();
    expect(counting.creates).toBe(0);
  });

  it('race: session cancelled while the provider call was in flight → new input retired', async () => {
    const id = await createSession(owner);
    const racing = new RacingProvider(async () => {
      await prisma.liveSession.update({ where: { id }, data: { status: 'CANCELLED' } });
    });

    const row = await handle('live_session.provision_requested', { liveSessionId: id }, racing);

    expect(row.processedAt).not.toBeNull();
    expect((await liveSession(id)).liveInputId).toBeNull();
    expect(racing.inspectLiveInput(await inputIdOf(id))?.isRetired).toBe(true);
  });

  it('race: a concurrent attempt stored a different input → ours retired, theirs kept', async () => {
    const id = await createSession(owner);
    const racing = new RacingProvider(async () => {
      await prisma.liveSession.update({ where: { id }, data: { liveInputId: 'otherattempt1' } });
    });

    await handle('live_session.provision_requested', { liveSessionId: id }, racing);

    expect((await liveSession(id)).liveInputId).toBe('otherattempt1');
    expect(racing.inspectLiveInput(await inputIdOf(id))?.isRetired).toBe(true);
  });

  it('race: a concurrent attempt stored the same input id → not retired', async () => {
    const id = await createSession(owner);
    const racing = new RacingProvider(async (liveInputId) => {
      await prisma.liveSession.update({ where: { id }, data: { liveInputId } });
    });

    await handle('live_session.provision_requested', { liveSessionId: id }, racing);

    const session = await liveSession(id);
    expect(session.liveInputId).not.toBeNull();
    expect(racing.inspectLiveInput(session.liveInputId ?? '')?.isRetired).toBe(false);
  });
});

describe('provision: no leaked inputs across attempts', () => {
  it('race-loss retire failure keeps the id pending and retries; the retry retires that id', async () => {
    const id = await createSession(owner);
    const flaky = new FlakyRetireProvider(async () => {
      await prisma.liveSession.update({ where: { id }, data: { status: 'CANCELLED' } });
    }, 1);
    const event = await insertEvent('live_session.provision_requested', { liveSessionId: id });
    const d = dispatcher(flaky);

    await d.pollOnce();

    const failed = await eventRow(event.id);
    expect(failed.processedAt).toBeNull();
    expect(failed.lastError).toMatch(/StreamProviderError: Fake retire failed: HTTP 503/);
    const [pendingId] = await redis.smembers(liveKeys.provisionPending(id));
    expect(pendingId).toBeDefined();
    expect(flaky.inspectLiveInput(pendingId ?? '')?.isRetired).toBe(false);

    await d.pollOnce(); // the retry

    expect((await eventRow(event.id)).processedAt).not.toBeNull();
    expect(flaky.inspectLiveInput(pendingId ?? '')?.isRetired).toBe(true);
    expect(await redis.smembers(liveKeys.provisionPending(id))).toEqual([]);
    expect(flaky.creates).toBe(1); // the retry did not create another input
    expect((await liveSession(id)).liveInputId).toBeNull();
  });

  it('retry after a failed DB write adopts the pending input instead of creating a second one', async () => {
    const id = await createSession(owner);
    const counting = new CountingProvider();
    // State left by an attempt that created the input, recorded it, then failed before the DB write.
    await redis.sadd(liveKeys.provisionPending(id), 'pendinginput1');

    await handle('live_session.provision_requested', { liveSessionId: id }, counting);

    expect(counting.creates).toBe(0);
    expect((await liveSession(id)).liveInputId).toBe('pendinginput1');
    expect(await redis.smembers(liveKeys.provisionPending(id))).toEqual([]);
  });

  it('happy path leaves no pending ids behind', async () => {
    const id = await createSession(owner);
    await handle('live_session.provision_requested', { liveSessionId: id });
    expect(await redis.exists(liveKeys.provisionPending(id))).toBe(0);
  });

  it('the stored input id is committed even when the event itself fails afterwards', async () => {
    const id = await createSession(owner);
    const publish = vi.spyOn(redis, 'publish').mockRejectedValueOnce(new Error('redis down'));
    const event = await insertEvent('live_session.provision_requested', { liveSessionId: id });
    const counting = new CountingProvider();
    const d = dispatcher(counting);

    await d.pollOnce(); // input stored, publish fails → event retried

    expect((await eventRow(event.id)).processedAt).toBeNull();
    const stored = (await liveSession(id)).liveInputId;
    expect(stored).not.toBeNull();

    const sub = await subscribe(container.url, liveKeys.events(id));
    await d.pollOnce(); // replay: nothing created, publish repeated

    expect((await eventRow(event.id)).processedAt).not.toBeNull();
    expect(counting.creates).toBe(1);
    expect((await liveSession(id)).liveInputId).toBe(stored);
    await vi.waitFor(() => {
      expect(sub.messages).toHaveLength(1);
    });
    await sub.close();
    publish.mockRestore();
  });
});

describe('live_session.ended / cancelled', () => {
  it('retires the live input on ended', async () => {
    const id = await createSession(owner, { status: 'ENDED' });
    const { liveInputId } = await provider.createLiveInput({ liveSessionId: id });

    const row = await handle('live_session.ended', {
      liveSessionId: id,
      vendorId: owner.vendorId,
      liveInputId,
      endReason: 'VENDOR',
    });

    expect(row.processedAt).not.toBeNull();
    expect(provider.inspectLiveInput(liveInputId)?.isRetired).toBe(true);
  });

  it('retires the live input on cancelled; no-op when liveInputId is null', async () => {
    const id = await createSession(owner, { status: 'CANCELLED' });
    const { liveInputId } = await provider.createLiveInput({ liveSessionId: id });

    await handle('live_session.cancelled', { liveSessionId: id, liveInputId });
    expect(provider.inspectLiveInput(liveInputId)?.isRetired).toBe(true);

    const row = await handle('live_session.cancelled', { liveSessionId: id, liveInputId: null });
    expect(row.processedAt).not.toBeNull();
    expect(row.lastError).toBeNull();
  });
});

describe('live_session.encoder_disconnected', () => {
  it('schedules one delayed grace job per disconnect (duplicates dedupe)', async () => {
    const id = await createSession(owner, { status: 'LIVE' });
    const disconnectedAt = new Date(Date.now() - 5_000);
    const payload = { liveSessionId: id, disconnectedAt: disconnectedAt.toISOString() };

    const first = await handle('live_session.encoder_disconnected', payload);
    const second = await handle('live_session.encoder_disconnected', payload);

    expect(first.processedAt).not.toBeNull();
    expect(second.processedAt).not.toBeNull();
    const jobId = graceJobId(id, disconnectedAt);
    expect(jobId).toBe(`grace-${id}-${disconnectedAt.getTime()}`);
    expect(await graceQueue.getDelayedCount()).toBe(1);
    const job = await graceQueue.getJob(jobId);
    expect(job?.data).toEqual(payload);
    // Delay counts from the disconnect itself: ~grace − 5 s.
    expect(job?.opts.delay).toBeGreaterThan((GRACE_SECONDS - 7) * 1_000);
    expect(job?.opts.delay).toBeLessThanOrEqual((GRACE_SECONDS - 5) * 1_000);
  });
});

describe('live_session.started and failures', () => {
  it('started is a logged no-op', async () => {
    const id = await createSession(owner, { status: 'LIVE' });
    const row = await handle('live_session.started', {
      liveSessionId: id,
      vendorId: owner.vendorId,
      startedAt: new Date().toISOString(),
    });
    expect(row.processedAt).not.toBeNull();
    expect(row.lastError).toBeNull();
  });

  it('a payload that does not match its event type is dead-lettered at once', async () => {
    const row = await handle('live_session.ended', { liveSessionId: ulid() });

    expect(row.processedAt).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toEqual(DEAD_LETTER_AT);
    expect(row.lastError).toMatch(/^PermanentError: invalid live_session.ended payload/);
  });

  it('a non-retryable provider error dead-letters at once', async () => {
    const id = await createSession(owner);
    const failing = new FailingProvider(
      new StreamProviderError('Cloudflare createLiveInput failed: HTTP 403', {
        status: 403,
        retryable: false,
      }),
    );

    const row = await handle('live_session.provision_requested', { liveSessionId: id }, failing);

    expect(failing.calls).toBe(1);
    expect(row.processedAt).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toEqual(DEAD_LETTER_AT);
    expect(row.lastError).toBe(
      'PermanentError: stream provider refused: Cloudflare createLiveInput failed: HTTP 403',
    );
  });

  it('a retryable provider error is retried until the attempts are exhausted', async () => {
    const id = await createSession(owner);
    const failing = new FailingProvider(
      new StreamProviderError('Cloudflare createLiveInput failed: HTTP 503', {
        status: 503,
        retryable: true,
      }),
    );
    const event = await insertEvent('live_session.provision_requested', { liveSessionId: id });
    const d = dispatcher(failing, { maxAttempts: 3 });

    await d.pollOnce();
    expect((await eventRow(event.id)).nextAttemptAt).not.toEqual(DEAD_LETTER_AT);
    await d.pollOnce();
    await d.pollOnce();
    await d.pollOnce(); // dead-lettered: no longer claimed

    expect(failing.calls).toBe(3);
    const row = await eventRow(event.id);
    expect(row.attempts).toBe(3);
    expect(row.processedAt).toBeNull();
    expect(row.nextAttemptAt).toEqual(DEAD_LETTER_AT);
    expect(row.lastError).toBe('StreamProviderError: Cloudflare createLiveInput failed: HTTP 503');
  });

  it('a realtime event that fails its schema is a retryable error, never published', async () => {
    const sub = await subscribe(container.url, liveKeys.events('not-a-ulid'));
    const error: unknown = await publishLiveEvent(redis, {
      type: 'session.provisioned',
      sessionId: 'not-a-ulid',
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(LiveEventValidationError);
    expect(error).not.toBeInstanceOf(PermanentError); // the dispatcher retries it
    expect(sub.messages).toEqual([]);
    await sub.close();
  });
});
