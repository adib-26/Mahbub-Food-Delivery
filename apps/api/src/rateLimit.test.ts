import { describe, expect, it } from 'vitest';
import {
  consumeMemoryRateLimit,
  consumeRateLimit,
  resetMemoryRateLimits,
  useRateLimitRedisForTests,
} from './rateLimit';

describe('consumeMemoryRateLimit', () => {
  it('allows the configured number of hits and then refuses until the window resets', () => {
    resetMemoryRateLimits();
    const first = consumeMemoryRateLimit('geocode:user', 1_000, 2, 1_000);
    const second = consumeMemoryRateLimit('geocode:user', 1_000, 2, 1_100);
    const third = consumeMemoryRateLimit('geocode:user', 1_000, 2, 1_200);
    const later = consumeMemoryRateLimit('geocode:user', 1_000, 2, 2_100);

    expect(first.allowed).toBe(true);
    expect(second.remaining).toBe(0);
    expect(third.allowed).toBe(false);
    expect(later.allowed).toBe(true);
  });
});

describe('consumeRateLimit with Redis', () => {
  it('counts through the shared client instead of process memory', async () => {
    resetMemoryRateLimits();
    const keys = new Map<string, { count: number; ttl: number }>();
    useRateLimitRedisForTests({
      async set(key, _value, options) {
        if (!keys.has(key)) keys.set(key, { count: 0, ttl: options.PX });
      },
      async incr(key) {
        const bucket = keys.get(key) || { count: 0, ttl: 1_000 };
        bucket.count += 1;
        keys.set(key, bucket);
        return bucket.count;
      },
      async pTTL(key) {
        return keys.get(key)?.ttl ?? -1;
      },
      async pExpire(key, ms) {
        const bucket = keys.get(key);
        if (bucket) bucket.ttl = ms;
      },
    });

    const first = await consumeRateLimit('api:1', 5_000, 1, 10);
    const second = await consumeRateLimit('api:1', 5_000, 1, 20);
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    expect(keys.has('mahbub:rl:api:1')).toBe(true);
    useRateLimitRedisForTests(null);
  });
});
