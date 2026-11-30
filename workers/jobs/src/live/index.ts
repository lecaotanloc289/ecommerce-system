import { createStreamProvider, type StreamProvider } from '@repo/streaming';
import { Redis } from 'ioredis';
import type { Env } from '../env';
import type { LiveSessionDeps } from '../handlers/live-session';
import { describeError, type Logger } from '../logger';
import { COMMAND_TIMEOUT_MS } from '../redis';
import { LiveGraceWorker } from './grace-worker';
import { streamProviderConfig } from './stream-provider';

/** Live-shopping runtime: what the `live_session.*` handlers need + the grace queue worker. */
export interface LiveShopping {
  handlerDeps: LiveSessionDeps;
  /** Starts consuming `live-disconnect-grace` jobs. */
  start(): void;
  /** Drains the grace worker, closes its queue and the two connections made here. Idempotent. */
  close(): Promise<void>;
}

export function createLiveShopping(
  env: Env,
  /** BullMQ connection (`connectRedis`), shared with the job scheduler. */
  bullConnection: Redis,
  log: Logger,
  streamProvider: StreamProvider = createStreamProvider(streamProviderConfig(env)),
): LiveShopping {
  // Own connection for PUBLISH / key commands: default retry limits, so a Redis outage fails the
  // handler (retried with backoff) instead of parking the command behind BullMQ's endless retries;
  // `commandTimeout` does the same for a Redis that stops answering (`COMMAND_TIMEOUT_MS`).
  const redis = new Redis(env.REDIS_URL, { commandTimeout: COMMAND_TIMEOUT_MS });
  // Own connection for adding grace jobs, offline queue disabled: the add runs inside the event's
  // DB transaction (`live_session.encoder_disconnected`), so during a Redis outage it must fail at
  // once. On `bullConnection` it would wait for Redis for ever, holding the row lock, a DB
  // connection and the dispatcher lane — one such event would stall every other outbox event.
  // A stalled (connected, silent) Redis is cut off by `commandTimeout`.
  const producer = new Redis(env.REDIS_URL, {
    enableOfflineQueue: false,
    commandTimeout: COMMAND_TIMEOUT_MS,
  });
  for (const [name, connection] of [
    ['publish', redis],
    ['grace-producer', producer],
  ] as const) {
    connection.on('error', (error) => {
      log.warn({ connection: name, err: describeError(error) }, 'live redis error');
    });
  }
  // Same meaning as for the dispatcher: parallel units of work, each needing a DB connection.
  const grace = new LiveGraceWorker(
    { worker: bullConnection, producer, publish: redis },
    log,
    env.OUTBOX_CONCURRENCY,
  );
  let closing: Promise<void> | null = null;
  return {
    handlerDeps: { redis, streamProvider, graceQueue: grace.queue },
    start: () => {
      grace.start();
    },
    close: () => {
      closing ??= (async () => {
        await grace.close();
        await Promise.all([closeConnection(redis), closeConnection(producer)]);
      })();
      return closing;
    },
  };
}

/**
 * QUIT when connected, else just drop the socket: shutdown never waits for an unreachable Redis
 * (an unanswered QUIT fails after `COMMAND_TIMEOUT_MS`, then the socket is dropped too).
 */
async function closeConnection(connection: Redis): Promise<void> {
  if (connection.status !== 'ready') {
    connection.disconnect();
    return;
  }
  await connection.quit().catch(() => {
    connection.disconnect();
  });
}
