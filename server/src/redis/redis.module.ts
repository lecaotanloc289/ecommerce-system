import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';

/** Injection token for the shared ioredis client. */
export const REDIS = Symbol('REDIS');

/**
 * Upper bound for one Redis command, time spent in the offline queue while reconnecting included.
 * Every request passes the Redis rate limiter, so a Redis that accepts connections but stops
 * answering (stalled server, half-open TCP after a network drop) would otherwise hang every request
 * until the OS gives up on the socket. In-region latency is a few ms and the API issues no blocking
 * commands. A timed-out command rejects like any Redis error (the default rate-limit bucket fails
 * open, strict routes fail closed). Inherited by `duplicate()` (the live SSE subscriber).
 */
export const REDIS_COMMAND_TIMEOUT_MS = 2_000;

export function createRedisClient(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 3, commandTimeout: REDIS_COMMAND_TIMEOUT_MS });
}

/** QUIT when connected, else (or if QUIT fails) drop the socket: shutdown never waits on Redis. */
export async function closeRedisClient(redis: Redis): Promise<void> {
  if (redis.status !== 'ready') {
    redis.disconnect();
    return;
  }
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ENV],
      useFactory: (env: Env): Redis => createRedisClient(env.REDIS_URL),
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await closeRedisClient(this.redis);
  }
}
