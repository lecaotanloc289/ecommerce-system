import { Redis } from 'ioredis';

/**
 * Upper bound for one command on the worker's own non-BullMQ connections (live PUBLISH / key
 * commands and the grace-job producer, `src/live/index.ts`). Their callers run inside an outbox
 * event's DB transaction and hold a dispatcher lane, so a Redis that accepts connections but stops
 * answering (stalled server, half-open TCP after a network drop) must fail the handler — retried
 * with backoff — instead of parking the lane, and with it every other outbox event, until the OS
 * drops the socket. Far below the 60 s event transaction. Not for the BullMQ connection: its
 * blocking commands wait by design.
 */
export const COMMAND_TIMEOUT_MS = 5_000;

/**
 * Redis connection for BullMQ (roadmap D10). The outbox dispatcher does not need it — it is
 * opened and pinged at boot so a bad `REDIS_URL` fails fast, and T3.2's repeatable jobs reuse it
 * (`new Queue(name, { connection })`). BullMQ requires `maxRetriesPerRequest: null`.
 */
export async function connectRedis(url: string): Promise<Redis> {
  const redis = new Redis(url, { maxRetriesPerRequest: null, lazyConnect: true });
  await redis.connect();
  await redis.ping();
  return redis;
}
