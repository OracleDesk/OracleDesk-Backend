import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { sendError, sendSuccess } from '../utils/response.util';
import {
  createChallenge,
  createPowSalt,
  verifyChallenge,
} from '../services/auth.service';
import { createContractChallenge, verifyContractChallenge } from '../services/sep45.service';
import { signToken } from '../middlewares/auth.middleware';
import { clearSessionCookies, readSessionCookie, setSessionCookies } from '../lib/session-cookie';
import { revokeSid } from '../services/session-revocation.service';
import { challengeSchema, contractVerifySchema, verifySchema } from '../validators/auth.validator';

const contractChallengeSchema = z.object({
  account: z.string().min(1),
  home_domain: z.string().min(1).optional(),
});

function invalid(res: Response, error: z.ZodError): void {
  sendError(res, 400, 'VALIDATION_ERROR', 'Invalid request body', error.flatten().fieldErrors as Record<string, unknown>);
}

/** POST /auth/challenge — { address, memo?, pow? } → challenge transaction */
export async function postChallenge(req: Request, res: Response): Promise<void> {
  // Already validated by validate({ body: challengeSchema }) on the route (#464).
  const body = req.body as z.infer<typeof challengeSchema>;
  const result = await createChallenge(body.address, body.memo, {
    ip: req.ip,
    pow: body.pow ?? null,
  });
  if (result.pow) res.setHeader('X-Auth-PoW', `bits=${result.pow.bits}; salt=${result.pow.salt}`);
  sendSuccess(res, result);
}

/** Claims carried by every access token; read here only for `sid`/`exp`. */
interface MinimalClaims {
  sid?: string;
  exp: number;
}

/**
 * Shared by /verify and /contract/verify: when the caller asked for cookie
 * mode, set the cookies and return the frontend's `AuthSession` shape (no
 * `token`); otherwise keep today's bearer body unchanged (#390).
 */
function respondWithSession(
  req: Request,
  res: Response,
  result: { token: string; userId: string; walletAddress: string },
): void {
  if (req.get('x-session-mode') !== 'cookie') {
    sendSuccess(res, result);
    return;
  }
  const claims = jwt.decode(result.token) as MinimalClaims | null;
  if (!claims?.sid) {
    // Should not happen: signToken always mints a sid. Fail safe to bearer body.
    sendSuccess(res, result);
    return;
  }
  const csrfToken = setSessionCookies(res, result.token, claims.sid, claims.exp);
  sendSuccess(res, {
    userId: result.userId,
    walletAddress: result.walletAddress,
    csrfToken,
    expiresAt: claims.exp,
  });
}

/** POST /auth/verify — { address, signed, memo? } → { token, userId, walletAddress } (or cookies in cookie mode) */
export async function postVerify(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof verifySchema>;
  const result = await verifyChallenge(body.address, body.signed, body.memo);
  respondWithSession(req, res, result);
}

/**
 * POST /auth/refresh — issue a new access token without a new wallet proof.
 * auth_time is copied from the current token, never reset, so a refresh cannot
 * upgrade an old session past an admin step-up check (#49).
 */
export async function postRefresh(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    sendError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  const user = req.user;
  const token = signToken(user.userId, user.walletAddress, {
    account: user.account,
    subId: user.subId,
    subIdKind: user.subIdKind,
    accountType: user.accountType,
    authTime: user.auth_time ?? user.iat,
  });
  // Cookie transport rotates the cookie in place instead of returning a
  // bearer token the frontend would never read (#390).
  if (req.authTransport === 'cookie') {
    const claims = jwt.decode(token) as MinimalClaims | null;
    if (claims?.sid) {
      const csrfToken = setSessionCookies(res, token, claims.sid, claims.exp);
      sendSuccess(res, { userId: user.userId, walletAddress: user.walletAddress, csrfToken, expiresAt: claims.exp });
      return;
    }
  }
  sendSuccess(res, { token, userId: user.userId, walletAddress: user.walletAddress });
}

/** GET /auth/session — current session from either transport (#390). */
export async function getSession(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    sendError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  sendSuccess(res, {
    userId: req.user.userId,
    walletAddress: req.user.walletAddress,
    expiresAt: req.user.exp,
  });
}

/**
 * POST /auth/upgrade — bearer-only. Migrates a legacy bearer session to the
 * cookie transport, revoking the old sid so the bearer token the client is
 * about to discard cannot keep working indefinitely (#390).
 */
export async function postUpgrade(req: Request, res: Response): Promise<void> {
  if (req.authTransport === 'cookie') {
    sendError(res, 400, 'UPGRADE_REQUIRES_BEARER', 'This endpoint migrates a bearer session to cookies');
    return;
  }
  if (!req.user) {
    // Matches the frontend contract: migrateLegacySession() must see 401 for
    // a dead token, never 404, or every legacy token gets discarded (#390).
    sendError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  const user = req.user;
  const token = signToken(user.userId, user.walletAddress, {
    account: user.account,
    subId: user.subId,
    subIdKind: user.subIdKind,
    accountType: user.accountType,
    authTime: user.auth_time ?? user.iat,
  });
  const claims = jwt.decode(token) as MinimalClaims | null;
  if (!claims?.sid) {
    sendError(res, 500, 'INTERNAL_ERROR', 'Could not mint a session');
    return;
  }
  const csrfToken = setSessionCookies(res, token, claims.sid, claims.exp);
  if (user.sid) await revokeSid(user.sid, user.exp);
  sendSuccess(res, { userId: user.userId, walletAddress: user.walletAddress, csrfToken, expiresAt: claims.exp });
}

/**
 * POST /auth/logout — revokes the current sid (if any) and clears both
 * cookies. Always 204, even for an already-expired token, so the frontend's
 * pendingLogout chain never hangs (#390).
 */
export async function postLogout(req: Request, res: Response): Promise<void> {
  if (req.user?.sid) {
    await revokeSid(req.user.sid, req.user.exp);
  } else {
    // Token may be expired/invalid; still try to read a sid to revoke it,
    // but never fail the logout over it.
    const raw = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : readSessionCookie(req);
    if (raw) {
      try {
        const decoded = jwt.decode(raw) as MinimalClaims | null;
        if (decoded?.sid) await revokeSid(decoded.sid, decoded.exp);
      } catch {
        // ignore
      }
    }
  }
  clearSessionCookies(res);
  res.status(204).end();
}

/** GET /auth/challenge/pow — single-use salt for the hashcash-style PoW. */
export async function getPowChallenge(_req: Request, res: Response): Promise<void> {
  sendSuccess(res, await createPowSalt());
}

/** GET /auth/contract/challenge — SEP-45 authorization entries (#47). */
export async function getContractChallenge(req: Request, res: Response): Promise<void> {
  const parsed = contractChallengeSchema.safeParse(req.query);
  if (!parsed.success) {
    invalid(res, parsed.error);
    return;
  }
  sendSuccess(res, await createContractChallenge(parsed.data.account, parsed.data.home_domain));
}

/** POST /auth/contract/verify — signed SEP-45 entries → a JWT (#47). */
export async function postContractVerify(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof contractVerifySchema>;
  const result = await verifyContractChallenge(body.authorization_entries);
  respondWithSession(req, res, result);
}
