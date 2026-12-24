import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import { getRedis } from './redis';
import { logger } from './logger';

/**
 * Behaviour when the shared store is unreachable (#423).
 *  - `closed`: the request is refused with 503 RATE_LIMIT_UNAVAILABLE. Used for
 *    auth, paid LLM and signing routes, where an unlimited caller is costly.
 *  - `local`: counting falls back to a per-process store. Used for general reads.
 */
export type FailMode = 'closed' | 'local';

export class RateLimitUnavailableError extends Error {
  constructor() {
    super('Rate limit store unavailable');
    this.name = 'RateLimitUnavailableError';
  }
}

/** Atomic fixed-window counter. Expiry is set by Redis, never by a pod's clock. */
const HIT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}`;

const FAILURE_LOG_INTERVAL_MS = 30_000;

/** express-rate-limit store shared by every API pod through Redis (#423). */
export class RedisRateLimitStore implements Store {
  localKeys = false;
  prefix: string;
  private windowMs = 60_000;
  private readonly local = new MemoryStore();
  private lastFailureLog = 0;

  constructor(name: string, private readonly failMode: FailMode) {
    this.prefix = `rl:${name}:`;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.local.init(options);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    try {
      const [hits, ttl] = (await getRedis().eval(HIT_SCRIPT, 1, this.prefix + key, String(this.windowMs))) as [number, number];
      return { totalHits: Number(hits), resetTime: new Date(Date.now() + Math.max(0, Number(ttl))) };
    } catch (err) {
      this.noteFailure(err);
      if (this.failMode === 'closed') throw new RateLimitUnavailableError();
      return this.local.increment(key);
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await getRedis().decr(this.prefix + key);
    } catch (err) {
      this.noteFailure(err);
      await this.local.decrement(key);
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await getRedis().del(this.prefix + key);
    } catch (err) {
      this.noteFailure(err);
    }
    await this.local.resetKey(key);
  }

  private noteFailure(err: unknown): void {
    const now = Date.now();
    if (now - this.lastFailureLog < FAILURE_LOG_INTERVAL_MS) return;
    this.lastFailureLog = now;
    logger.warn({ err, store: this.prefix, failMode: this.failMode }, 'Rate-limit store unavailable');
  }
}
