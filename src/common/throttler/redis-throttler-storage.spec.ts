import { RedisService } from '../redis/redis.service';
import { RedisThrottlerStorage } from './redis-throttler-storage';

describe('RedisThrottlerStorage', () => {
  const countHit = jest.fn();
  const storage = () => new RedisThrottlerStorage({ countHit } as unknown as RedisService);

  it('says how long the current window still lasts', async () => {
    countHit.mockResolvedValue({ count: 4, secondsLeft: 17 });
    expect(await storage().increment('ip:1', 60_000, 3, 60_000, 'default')).toEqual({
      totalHits: 4,
      timeToExpire: 17,
      isBlocked: true,
      timeToBlockExpire: 17,
    });
  });

  it('keeps limiting from memory while Redis is down', async () => {
    countHit.mockResolvedValue(null);
    const limited = storage();
    for (let i = 0; i < 3; i++) {
      expect((await limited.increment('ip:1', 60_000, 3, 0, 'otp-send-short')).isBlocked).toBe(false);
    }
    expect((await limited.increment('ip:1', 60_000, 3, 0, 'otp-send-short')).isBlocked).toBe(true);
  });
});
