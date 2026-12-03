import type { NextFunction, Request, Response } from 'express';

export type RateDecision = { allowed: boolean; limit: number; remaining: number; resetAt: number };

type MemoryBucket = { count: number; resetAt: number };
const memoryBuckets = new Map<string, MemoryBucket>();

export function resetMemoryRateLimits() {
  memoryBuckets.clear();
}

export function consumeMemoryRateLimit(key: string, windowMs: number, max: number, now = Date.now()): RateDecision {
  const bucket = memoryBuckets.get(key);
  const active = !bucket || bucket.resetAt <= now ? { count: 0, resetAt: now + windowMs } : bucket;
  active.count += 1;
  memoryBuckets.set(key, active);
  return decision(max, active.count, active.resetAt);
}

function decision(max: number, count: number, resetAt: number): RateDecision {
  return { allowed: count <= max, limit: max, remaining: Math.max(0, max - count), resetAt };
}

type RedisCommander = {
  set: (key: string, value: string, options: { PX: number; NX: true }) => Promise<unknown>;
  incr: (key: string) => Promise<number>;
  pTTL: (key: string) => Promise<number>;
  pExpire: (key: string, ms: number) => Promise<unknown>;
};

let redisClient: RedisCommander | undefined;
let redisUnavailable = false;

export function useRateLimitRedisForTests(client: RedisCommander | null) {
  redisClient = client ?? undefined;
  redisUnavailable = false;
}

async function sharedRedis(): Promise<RedisCommander | undefined> {
  if (redisClient) return redisClient;
  const url = process.env.REDIS_URL?.trim();
  if (!url || redisUnavailable) return undefined;
  try {
    const { createClient } = await import('redis');
    const client = createClient({ url });
    client.on('error', () => undefined);
    await client.connect();
    redisClient = client;
    return redisClient;
  } catch (error) {
    redisUnavailable = true;
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'redis_rate_limit_unavailable',
        error: error instanceof Error ? error.message : 'Unknown error',
      }),
    );
    return undefined;
  }
}

export async function consumeRateLimit(
  key: string,
  windowMs: number,
  max: number,
  now = Date.now(),
): Promise<RateDecision> {
  const redis = await sharedRedis();
  if (!redis) return consumeMemoryRateLimit(key, windowMs, max, now);
  const redisKey = `mahbub:rl:${key}`;
  await redis.set(redisKey, '0', { PX: windowMs, NX: true });
  const count = await redis.incr(redisKey);
  let ttl = await redis.pTTL(redisKey);
  if (ttl < 0) {
    await redis.pExpire(redisKey, windowMs);
    ttl = windowMs;
  }
  return decision(max, count, now + ttl);
}

function applyHeaders(res: Response, result: RateDecision) {
  res.setHeader('RateLimit-Limit', String(result.limit));
  res.setHeader('RateLimit-Remaining', String(result.remaining));
  res.setHeader('RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
}

export function rateLimit(options: { windowMs: number; max: number; scope: string; key?: (req: Request) => string }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const id = options.key?.(req) || req.ip || 'unknown';
    void consumeRateLimit(`${options.scope}:${id}`, options.windowMs, options.max)
      .then((result) => {
        applyHeaders(res, result);
        if (!result.allowed)
          return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
        return next();
      })
      .catch(next);
  };
}

export function userRateLimit(options: { windowMs: number; max: number; scope: string }) {
  return rateLimit({
    ...options,
    key: (req) => (req as Request & { userId?: string }).userId || req.ip || 'unknown',
  });
}
