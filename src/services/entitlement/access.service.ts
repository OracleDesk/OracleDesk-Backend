/**
 * Entitlement token persistence and verification (#437).
 *
 * `issueEntitlementToken` (token.service.ts) only mints a signed JWS; nothing
 * connected it to a durable record, so revoking a pass never revoked the
 * tokens it had already handed out, and no check compared the token's
 * subject to the caller presenting it. This module closes both gaps:
 * every issued token is persisted against its subscription
 * (`entitlement_tokens`), and every premium read goes through
 * `verifyTraceEntitlement`, which enforces revocation, subject binding and
 * that the backing subscription is still active.
 */
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../middlewares/error.middleware';
import { isEntitlementRevoked, revokeEntitlement } from './revocation.service';
import {
  getEntitlementJwks,
  verifyEntitlementToken,
  type EntitlementVerificationFailure,
} from './token.service';

export type EntitlementDenial =
  | EntitlementVerificationFailure
  | 'SUBJECT_MISMATCH'
  | 'UNKNOWN_TOKEN'
  | 'SUBSCRIPTION_INACTIVE'
  | 'STORE_UNAVAILABLE';

export type EntitlementAccessType = 'DAILY_PASS' | 'PER_TRACE';

export type EntitlementResult =
  | { ok: true; subscriptionId: string | null; accessType: EntitlementAccessType }
  | { ok: false; reason: EntitlementDenial };

/** Mirrors the window predicate `checkAccess` uses, so both paths agree. */
export function isActiveNow(
  sub: { status: string; startsAt: Date | null; endsAt: Date | null; expiresAt: Date | null },
  now: Date,
): boolean {
  if (sub.status !== 'ACTIVE') return false;
  if (sub.startsAt && sub.startsAt > now) return false;
  const end = sub.endsAt ?? sub.expiresAt;
  if (!end) return true;
  return end > now;
}

/**
 * Persists an issued entitlement token against its subscription. If this
 * insert fails, the caller must not hand the token back — an unrecorded
 * token could never be revoked.
 */
export async function recordIssuedEntitlement(params: {
  jti: string;
  userId: string;
  subscriptionId: string | null;
  traceId: string;
  expiresAt: Date;
}): Promise<void> {
  try {
    await prisma.entitlementToken.create({
      data: {
        jti: params.jti,
        userId: params.userId,
        subscriptionId: params.subscriptionId,
        traceId: params.traceId,
        expiresAt: params.expiresAt,
      },
    });
  } catch (err) {
    logger.error({ err, jti: params.jti }, 'Could not persist issued entitlement token');
    throw new AppError(503, 'ENTITLEMENT_UNAVAILABLE', 'Could not issue a trace entitlement token');
  }
}

/**
 * Verifies a presented entitlement token for a premium read. Checks, in
 * order: signature/exp/issuer/audience/trace match and revocation (via the
 * reference verifier), subject binding to the logged-in caller (when one is
 * present), persistence, and that the backing subscription is still active.
 * A presented but invalid token never upgrades access — callers must treat
 * `{ ok: false }` the same as "no token presented".
 */
export async function verifyTraceEntitlement(
  token: string,
  traceId: string,
  user?: { userId: string },
): Promise<EntitlementResult> {
  const verified = await verifyEntitlementToken({
    token,
    jwks: getEntitlementJwks(),
    audience: config.X402_ENTITLEMENT_AUDIENCE,
    traceId,
    isRevoked: isEntitlementRevoked,
  });
  if (!verified.valid) return { ok: false, reason: verified.reason };

  // sub is the internal user UUID, never the wallet address (SEP-45
  // contract-account users would otherwise always fail this check).
  if (user && verified.claims.sub !== user.userId) {
    return { ok: false, reason: 'SUBJECT_MISMATCH' };
  }

  let row;
  try {
    row = await prisma.entitlementToken.findUnique({ where: { jti: verified.claims.jti } });
  } catch (err) {
    logger.warn({ err, jti: verified.claims.jti }, 'Entitlement token lookup failed');
    return { ok: false, reason: 'STORE_UNAVAILABLE' };
  }
  if (!row || row.revokedAt) return { ok: false, reason: row ? 'REVOKED' : 'UNKNOWN_TOKEN' };

  if (!row.subscriptionId) {
    // Bearer-only use with no subscription behind the token (should not
    // happen post-#437, but deny rather than guess).
    return { ok: false, reason: 'SUBSCRIPTION_INACTIVE' };
  }
  const sub = await prisma.subscription.findUnique({ where: { id: row.subscriptionId } });
  if (!sub || !isActiveNow(sub, new Date())) {
    return { ok: false, reason: 'SUBSCRIPTION_INACTIVE' };
  }
  return { ok: true, subscriptionId: sub.id, accessType: sub.type as EntitlementAccessType };
}

/**
 * Revokes every unrevoked, unexpired token for a subscription (pass
 * cancellation, refund, or expiry). The DB update happens before the Redis
 * write, so a Redis failure still denies access through the row check in
 * `verifyTraceEntitlement`; Redis errors are logged, never thrown.
 */
export async function revokeSubscriptionEntitlements(
  subscriptionId: string,
  reason: string,
  now = new Date(),
): Promise<number> {
  const rows = await prisma.entitlementToken.findMany({
    where: { subscriptionId, revokedAt: null, expiresAt: { gt: now } },
  });
  if (rows.length === 0) return 0;

  await prisma.entitlementToken.updateMany({
    where: { jti: { in: rows.map((r) => r.jti) } },
    data: { revokedAt: now },
  });

  for (const row of rows) {
    const ttlSeconds = Math.ceil((row.expiresAt.getTime() - now.getTime()) / 1000);
    try {
      await revokeEntitlement(row.jti, ttlSeconds);
    } catch (err) {
      logger.error({ err, jti: row.jti }, 'Failed to write entitlement revocation to the fast-path store');
    }
  }

  logger.info({ subscriptionId, reason, revoked: rows.length }, 'Entitlements revoked');
  return rows.length;
}

/** Deletes long-expired token rows; called from expireStaleSubscriptions. */
export async function pruneExpiredEntitlementTokens(olderThan: Date): Promise<number> {
  const { count } = await prisma.entitlementToken.deleteMany({
    where: { expiresAt: { lt: olderThan } },
  });
  return count;
}
