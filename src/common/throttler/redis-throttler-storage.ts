import { Injectable } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { RedisService } from '../redis/redis.service';
import { LruThrottlerStorage } from './lru-throttler-storage';

/** Counts in Redis, and in this server's own memory while Redis cannot be used. */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly memory = new LruThrottlerStorage();

  constructor(private readonly redis: RedisService) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    _blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const hit = await this.redis.countHit(
      `kickat:throttle:${throttlerName}:${key}`,
      Math.max(1, Math.ceil(ttl / 1000)),
    );
    if (!hit) return this.memory.increment(key, ttl, limit, 0, throttlerName);

    const isBlocked = hit.count > limit;
    return {
      totalHits: hit.count,
      timeToExpire: hit.secondsLeft,
      isBlocked,
      // Blocked until the window ends, not for a whole new one
      timeToBlockExpire: isBlocked ? hit.secondsLeft : 0,
    };
  }

  async reset(key: string, throttlerName: string): Promise<void> {
    this.memory.delete(key, throttlerName);
    await this.redis.del(`kickat:throttle:${throttlerName}:${key}`);
  }
}
