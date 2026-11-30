import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import type { z } from 'zod';
import { REDIS } from '../redis/redis.module';

/** How long a computed report is served from Redis (G11: "cache Redis ngắn"). */
export const ANALYTICS_CACHE_TTL_SECONDS = 60;

/**
 * Short read-through cache for the aggregate reports. A report is cached under a key that names
 * everything it depends on (kind, scope, resolved range, currency, viewer kind); the value is the
 * response JSON, parsed back through its schema. Redis errors are logged and the report is
 * computed (a report is never blocked by the cache). Work-queue counts are not cached.
 */
@Injectable()
export class AnalyticsCache {
  private readonly logger = new Logger(AnalyticsCache.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async remember<S extends z.ZodType>(
    key: string,
    schema: S,
    compute: () => Promise<z.output<S>>,
  ): Promise<z.output<S>> {
    const fullKey = `analytics:${key}`;
    try {
      const raw = await this.redis.get(fullKey);
      if (raw !== null) {
        const parsed = schema.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data;
      }
    } catch (error) {
      this.logger.warn({ err: error, key: fullKey }, 'analytics cache read failed');
    }
    const value = await compute();
    try {
      await this.redis.set(fullKey, JSON.stringify(value), 'EX', ANALYTICS_CACHE_TTL_SECONDS);
    } catch (error) {
      this.logger.warn({ err: error, key: fullKey }, 'analytics cache write failed');
    }
    return value;
  }
}
