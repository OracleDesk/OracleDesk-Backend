import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../config';
import { RateLimitUnavailableError, RedisRateLimitStore, type FailMode } from '../lib/rate-limit-store';
import { sendError } from '../utils/response.util';
import { normalizeWalletKey } from './rate-identity';

const body = (requestId?: string) => ({
  ok: false,
  data: null,
  error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.', requestId },
});

/** What a limiter counts by: the client IP, the target wallet, or a custom key. */
export type KeyStrategy = 'ip' | 'wallet' | ((req: Request) => string | null);

const ipKey = (req: Request): string => `ip:${ipKeyGenerator(req.ip ?? '')}`;

/** Null means the request carries no usable key for this strategy. */
function keyFor(strategy: KeyStrategy, req: Request): string | null {
  if (typeof strategy === 'function') return strategy(req);
  if (strategy === 'wallet') {
    const query = req.query as Record<string, unknown> | undefined;
    const wallet = normalizeWalletKey(req.body?.address ?? query?.address ?? query?.account);
    return wallet ? `wallet:${wallet}` : null;
  }
  return ipKey(req);
}

/**
 * Builds a limiter whose counters live in Redis so every API pod shares them and
 * a rolling deploy does not reset them (#423). `name` keys the counters.
 */
const limiter = (
  name: string,
  windowMs: number,
  limit: number,
  failMode: FailMode,
  key: KeyStrategy = 'ip',
): RequestHandler => {
  const inner = rateLimit({
    windowMs,
    limit,
    store: new RedisRateLimitStore(name, failMode),
    keyGenerator: (req) => keyFor(key, req as Request) ?? ipKey(req as Request),
    standardHeaders: true,
    legacyHeaders: false,
    message: (_req: unknown, res: { getHeader(name: string): unknown }) => {
      const id = res.getHeader('X-Request-Id');
      return body(typeof id === 'string' ? id : undefined);
    },
    // A request without a wallet is still counted by the IP limiter on the route.
    skip: (req) => config.NODE_ENV === 'test' || (key !== 'ip' && keyFor(key, req as Request) === null),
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
/**
 * /auth/challenge, /auth/verify, /auth/contract/challenge: per target wallet, on top of
 * the per-IP limit. Mounted before the handler so a flood of challenge requests for one
 * wallet is rejected before it can evict that wallet's pending challenge. Fails closed.
 */
export const authWalletLimiter = limiter('auth-wallet', 5 * 60 * 1000, config.RATE_LIMIT_AUTH_WALLET_PER_5MIN, 'closed', 'wallet');
/** /markets/generate: 5 per hour per IP (each run calls paid LLM APIs). Fails closed. */
export const generateLimiter = limiter('generate', 60 * 60 * 1000, 5, 'closed');

/** /signer/*: 30 requests per minute per IP (each prepare simulates against RPC). Fails closed. */
export const signerLimiter = limiter('signer', 60 * 1000, 30, 'closed');

/** /markets/:id/provenance: 30 requests per minute per IP. Public read, degrades locally. */
export const provenanceLimiter = limiter('provenance', 60 * 1000, 30, 'local');
