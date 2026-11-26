import { createStreamProvider, type StreamProvider } from '@repo/streaming';
import { Redis } from 'ioredis';
import type { Env } from '../env';
import type { LiveSessionDeps } from '../handlers/live-session';
import { describeError, type Logger } from '../logger';
import { LiveGraceWorker } from './grace-worker';
import { streamProviderConfig } from './stream-provider';

/** Live-shopping runtime: what the `live_session.*` handlers need + the grace queue worker. */
export interface LiveShopping {
  handlerDeps: LiveSessionDeps;
  /** Starts consuming `live-disconnect-grace` jobs. */
  start(): void;
  /** Drains the grace worker, closes its queue and the publish connection. Idempotent. */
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
  // handler (retried with backoff) instead of parking the command behind BullMQ's endless retries.
  const redis = new Redis(env.REDIS_URL);
  redis.on('error', (error) => {
    log.warn({ err: describeError(error) }, 'live redis error');
  });
  // Same meaning as for the dispatcher: parallel units of work, each needing a DB connection.
  const grace = new LiveGraceWorker(bullConnection, redis, log, env.OUTBOX_CONCURRENCY);
  let closing: Promise<void> | null = null;
  return {
    handlerDeps: { redis, streamProvider, graceQueue: grace.queue },
    start: () => {
      grace.start();
    },
    close: () => {
      closing ??= (async () => {
        await grace.close();
        await redis.quit();
      })();
      return closing;
    },
  };
}
