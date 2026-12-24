import rateLimit from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../config';
import { RateLimitUnavailableError, RedisRateLimitStore, type FailMode } from '../lib/rate-limit-store';
import { sendError } from '../utils/response.util';

const body = (requestId?: string) => ({
  ok: false,
  data: null,
  error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.', requestId },
});

/**
 * Builds a limiter whose counters live in Redis so every API pod shares them and
 * a rolling deploy does not reset them (#423). `name` keys the counters.
 */
const limiter = (name: string, windowMs: number, limit: number, failMode: FailMode): RequestHandler => {
  const inner = rateLimit({
    windowMs,
    limit,
    store: new RedisRateLimitStore(name, failMode),
    standardHeaders: true,
    legacyHeaders: false,
    message: (_req: unknown, res: { getHeader(name: string): unknown }) => {
      const id = res.getHeader('X-Request-Id');
      return body(typeof id === 'string' ? id : undefined);
    },
    skip: () => config.NODE_ENV === 'test',
  });
  return (req: Request, res: Response, next: NextFunction) => {
    inner(req, res, (err?: unknown) => {
      if (err instanceof RateLimitUnavailableError) {
        res.setHeader('Retry-After', '5');
        sendError(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Rate limiting is temporarily unavailable. Try again shortly.');
        return;
      }
      next(err);
    });
  };
};

/** Whole API: 200 requests per 15 minutes per IP. General traffic degrades locally. */
export const globalLimiter = limiter('global', 15 * 60 * 1000, 200, 'local');
/** /auth/*: 20 requests per 5 minutes per IP. Fails closed. */
export const authLimiter = limiter('auth', 5 * 60 * 1000, 20, 'closed');
/** /markets/generate: 5 per hour per IP (each run calls paid LLM APIs). Fails closed. */
export const generateLimiter = limiter('generate', 60 * 60 * 1000, 5, 'closed');

/** /signer/*: 30 requests per minute per IP (each prepare simulates against RPC). Fails closed. */
export const signerLimiter = limiter('signer', 60 * 1000, 30, 'closed');

/** /markets/:id/provenance: 30 requests per minute per IP. Public read, degrades locally. */
export const provenanceLimiter = limiter('provenance', 60 * 1000, 30, 'local');
