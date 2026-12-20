import { Router } from 'express';
import {
  getContractChallenge,
  getPowChallenge,
  getSession,
  postChallenge,
  postContractVerify,
  postLogout,
  postRefresh,
  postUpgrade,
  postVerify,
} from '../controllers/auth.controller';
import { optionalAuth, requireAuth } from '../middlewares/auth.middleware';
import { authLimiter, authWalletLimiter } from '../middlewares/rate-limit.middleware';
import { validate } from '../middlewares/validate.middleware';
import { challengeSchema, contractVerifySchema, verifySchema } from '../validators/auth.validator';

const router = Router();

// No Idempotency-Key here (#123): /challenge is harmless to repeat, and
// /verify returns a JWT that must never be stored for replay (its GETDEL
// challenge already makes a duplicate fail with CHALLENGE_NOT_FOUND). The
// same applies to /upgrade and /logout (#390): a replayed /upgrade must
// never hand out someone else's cookie from a cached Set-Cookie.
router.post('/challenge', authLimiter, authWalletLimiter, validate({ body: challengeSchema }), postChallenge);
router.get('/challenge/pow', authLimiter, getPowChallenge);
router.post('/verify', authLimiter, authWalletLimiter, validate({ body: verifySchema }), postVerify);
// Refresh keeps the original wallet-proof time; it never performs step-up (#49).
router.post('/refresh', authLimiter, requireAuth, postRefresh);

// ── Cookie session transport (#390) ───────────────────────────────────────
router.get('/session', authLimiter, requireAuth, getSession);
router.post('/upgrade', authLimiter, requireAuth, postUpgrade);
router.post('/logout', authLimiter, optionalAuth, postLogout);

// SEP-45 (#47). Off unless SEP45_ENABLED=true and WEB_AUTH_CONTRACT_ID is set;
// the service returns 503 SEP45_UNAVAILABLE otherwise.
router.get('/contract/challenge', authLimiter, authWalletLimiter, getContractChallenge);
router.post('/contract/verify', authLimiter, validate({ body: contractVerifySchema }), postContractVerify);

export default router;
