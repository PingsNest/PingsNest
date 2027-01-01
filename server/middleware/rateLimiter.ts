import { Request, Response, NextFunction } from 'express';
import { cacheGet, cacheSet } from '../cache.js';

interface RateLimitOptions {
  windowMs?: number; // Time window in milliseconds (default: 1 min)
  max?: number;      // Max requests allowed per IP within windowMs (default: 100)
  message?: string;
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

function pruneMemoryBuckets(now: number): void {
  if (memoryBuckets.size < 5000) return;
  for (const [k, v] of memoryBuckets) {
    if (now > v.resetAt) memoryBuckets.delete(k);
  }
}

/**
 * Distributed sliding-window Rate Limiter Middleware backed by Redis,
 * with an automatic in-memory fallback when Redis is unavailable.
 */
export function rateLimiterMiddleware(options: RateLimitOptions = {}) {
  const windowMs = options.windowMs || 60 * 1000;
  const max = options.max || 100;
  const message = options.message || 'Too many requests from this IP, please try again later.';

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Skip rate limiting for internal readiness check and metrics scraper
    if (req.path === '/health' || req.path === '/metrics') {
      return next();
    }

    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const key = `ratelimit:${clientIp}`;
    const now = Date.now();

    let bucket: { count: number; resetAt: number } | null = null;
    let usingRedis = false;

    try {
      const cached = await cacheGet<{ count: number; resetAt: number }>(key);
      if (cached) {
        bucket = cached;
        usingRedis = true;
      }
    } catch {
      // Fall through to in-memory bucket
    }

    if (!bucket) {
      pruneMemoryBuckets(now);
      const mem = memoryBuckets.get(key);
      if (mem && now <= mem.resetAt) {
        bucket = mem;
      }
    }

    if (!bucket || now > bucket.resetAt) {
      const fresh = { count: 1, resetAt: now + windowMs };
      memoryBuckets.set(key, fresh);
      await cacheSet(key, fresh, Math.ceil(windowMs / 1000)).catch(() => {});
      res.setHeader('X-RateLimit-Limit', max);
      res.setHeader('X-RateLimit-Remaining', max - 1);
      return next();
    }

    if (bucket.count >= max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', retryAfter);
      res.setHeader('X-RateLimit-Limit', max);
      res.setHeader('X-RateLimit-Remaining', 0);
      res.status(429).json({ error: message, retryAfterSeconds: retryAfter });
      return;
    }

    bucket.count += 1;
    memoryBuckets.set(key, bucket);
    if (usingRedis) {
      const ttlSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      await cacheSet(key, bucket, ttlSeconds).catch(() => {});
    }

    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - bucket.count));
    next();
  };
}
