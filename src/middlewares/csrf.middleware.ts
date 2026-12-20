/**
 * Double-submit CSRF protection for the cookie session transport (#390).
 *
 * A cookie is sent automatically by the browser on every request to this
 * origin, so without this check any page could ride a signed-in user's
 * session into a state-changing call. Bearer-authenticated requests are
 * exempt: the token is never sent ambiently, so there is nothing for a
 * cross-site page to ride.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { sendError } from '../utils/response.util';
import { isAllowedOrigin } from '../lib/socket-limits';
import { CSRF_COOKIE, csrfFor, parseCookies, readSessionCookie } from '../lib/session-cookie';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) return next();
  if (req.headers.authorization !== undefined) return next(); // bearer: not ambient, no CSRF risk

  const session = readSessionCookie(req);
  if (!session) return next(); // anonymous request, nothing to protect

  // A present but disallowed Origin on a cookie-authenticated mutation is a
  // stronger signal than a missing one: browsers always send Origin on
  // fetch/XHR cross-site, so treat a missing Origin as same-origin (it is
  // the Origin header browsers omit for same-origin navigations in some
  // cases) but a wrong one as an attack, never as proof of same-origin.
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    sendError(res, 403, 'CSRF_INVALID', 'Missing or invalid CSRF token');
    return;
  }

  const header = req.get('x-csrf-token');
  const cookie = parseCookies(req)[CSRF_COOKIE];
  let sid: string | undefined;
  try {
    sid = (jwt.decode(session) as { sid?: string } | null)?.sid ?? undefined;
  } catch {
    sid = undefined;
  }

  if (
    !header ||
    !cookie ||
    !sid ||
    !timingSafeEqualStr(header, cookie) ||
    !timingSafeEqualStr(header, csrfFor(sid))
  ) {
    sendError(res, 403, 'CSRF_INVALID', 'Missing or invalid CSRF token');
    return;
  }
  next();
}
