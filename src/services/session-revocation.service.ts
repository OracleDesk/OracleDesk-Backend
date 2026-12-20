/**
 * Session (sid) revocation for the cookie transport (#390).
 *
 * A Redis denylist keyed by `sid`, checked by `decode()` in auth.middleware.ts
 * on every request (both bearer and cookie transports), so an upgraded or
 * logged-out session stops working immediately instead of riding out its JWT
 * exp. Separate from entitlement-token revocation (#437), which covers
 * trace-unlock tokens, not login sessions.
 */
import { logger } from '../lib/logger';
import { withRedis } from '../lib/redis';

function key(sid: string): string {
  return `auth:revoked-sid:${sid}`;
}

/** Revokes a session id until it would have expired anyway. */
export async function revokeSid(sid: string, exp: number): Promise<void> {
  const ttl = Math.max(1, exp - Math.floor(Date.now() / 1000));
  try {
    await withRedis((r) => r.set(key(sid), '1', 'EX', ttl));
  } catch (err) {
    logger.warn({ err, sid }, 'Could not write session revocation; relying on cookie clearing alone');
  }
}

/**
 * True when the sid has been explicitly revoked (upgrade or logout).
 * A Redis outage fails closed only for the cookie transport — see
 * auth.middleware.ts, which treats a thrown lookup for a cookie request as
 * 503 SESSION_STORE_UNAVAILABLE and otherwise lets bearer requests through
 * with the failure logged, matching current behaviour.
 */
export async function isSidRevoked(sid: string): Promise<boolean> {
  const value = await withRedis((r) => r.get(key(sid)));
  return value === '1';
}
