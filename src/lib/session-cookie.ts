/**
 * Cookie session transport for the frontend's cookie-mode auth (#390).
 *
 * Two cookies are issued together: `od_session` (httpOnly, carries the JWT)
 * and `od_csrf` (readable by JS, carries an HMAC bound to the session's
 * `sid`). The CSRF cookie is never trusted on its own — csrf.middleware.ts
 * requires it to match both the submitted `X-CSRF-Token` header and an
 * independently recomputed HMAC of the session's `sid`.
 */
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { config } from '../config';
import { secret } from '../config/secrets';

export const SESSION_COOKIE = 'od_session';
export const CSRF_COOKIE = 'od_csrf';

/** Parses `Cookie` header pairs; ignores malformed entries instead of throwing. */
export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

/** HMAC-binds a CSRF token to its session id so a planted cookie is useless without it. */
export function csrfFor(sid: string): string {
  return crypto.createHmac('sha256', secret('JWT_SECRET')).update(`csrf:${sid}`).digest('base64url');
}

function cookieOptions(exp: number): {
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
  path: string;
  domain?: string;
  expires: Date;
} {
  const opts = {
    secure: config.SESSION_COOKIE_SECURE,
    sameSite: config.SESSION_COOKIE_SAMESITE as 'lax' | 'strict' | 'none',
    path: '/',
    expires: new Date(exp * 1000),
  };
  return config.SESSION_COOKIE_DOMAIN ? { ...opts, domain: config.SESSION_COOKIE_DOMAIN } : opts;
}

/** Sets both session cookies and returns the CSRF token (also returned in the response body). */
export function setSessionCookies(res: Response, token: string, sid: string, exp: number): string {
  const common = cookieOptions(exp);
  res.cookie(SESSION_COOKIE, token, { ...common, httpOnly: true });
  const csrf = csrfFor(sid);
  res.cookie(CSRF_COOKIE, csrf, { ...common, httpOnly: false });
  return csrf;
}

export function clearSessionCookies(res: Response): void {
  const common = { path: '/', ...(config.SESSION_COOKIE_DOMAIN ? { domain: config.SESSION_COOKIE_DOMAIN } : {}) };
  res.clearCookie(SESSION_COOKIE, common);
  res.clearCookie(CSRF_COOKIE, common);
}

/** Reads the session JWT from the cookie, or undefined if absent. */
export function readSessionCookie(req: Request): string | undefined {
  return parseCookies(req)[SESSION_COOKIE];
}
