import { Inject, Injectable } from '@nestjs/common';
import { DomainError } from '@repo/core';
import type Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';
import {
  KYC_PRESIGN_DAILY_LIMIT,
  MEDIA_PRESIGN_DAILY_LIMIT,
  PRESIGN_QUOTA_WINDOW_SECONDS,
} from './storage.constants';
import type { StorageOwner } from './storage.service';

/**
 * Per-owner presign quota: a Redis counter per user (kyc) or vendor (media) in a fixed 24h window
 * that starts at the first presign. INCR + EXPIRE NX run in one MULTI, so the window is set once
 * and a crash cannot leave a counter without expiry. Redis errors propagate (500): the quota
 * fails closed, like the strict rate-limit tier.
 */
@Injectable()
export class UploadQuotaService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Counts one presign for `owner`; throws 429 `upload.error.quota-exceeded {limit}` past it. */
  async consume(owner: StorageOwner): Promise<void> {
    const [key, limit] =
      owner.type === 'user'
        ? [`upload:quota:user:${owner.userId}`, KYC_PRESIGN_DAILY_LIMIT]
        : [`upload:quota:vendor:${owner.vendorId}`, MEDIA_PRESIGN_DAILY_LIMIT];
    const results = await this.redis
      .multi()
      .incr(key)
      .expire(key, PRESIGN_QUOTA_WINDOW_SECONDS, 'NX')
      .exec();
    const [incrError, count] = results?.[0] ?? [new Error('upload quota: MULTI aborted'), null];
    if (incrError) throw incrError;
    if (typeof count !== 'number') throw new Error('upload quota: unexpected INCR reply');
    if (count > limit) throw new DomainError('upload.error.quota-exceeded', { limit });
  }
}
