import { createHash, randomBytes } from 'node:crypto';
import { canonicalBytes } from '../utils/hash.util';
import { config } from '../config';
import { loadKeks, sealTrace, openTrace, unwrapKey, type TraceEnvelopeV1 } from '../services/trace-crypto.service';
import { AppError } from '../middlewares/error.middleware';

const COMMIT_DOMAIN = Buffer.from('oracledesk.trace.commit.v1', 'ascii');

export function newTraceSalt(): Buffer { return randomBytes(32); }

export function traceCommitment(traceHash: Buffer, salt: Buffer): Buffer {
  if (traceHash.length !== 32 || salt.length !== 32) throw new Error('traceHash and salt must be 32 bytes');
  return createHash('sha256').update(COMMIT_DOMAIN).update(traceHash).update(salt).digest();
}

export function persistableSalt(salt: Buffer, traceId: string): { bytes: Buffer; kid: string } {
  const kek = loadKeks().get(config.TRACE_KEK_ACTIVE);
  if (!kek) {
    throw new AppError(503, 'TRACE_KEK_NOT_CONFIGURED', 'Commit-reveal requires the active trace key-encryption key');
  }
  const sealed = sealTrace(salt, {
    traceId, agentType: 'TRADER', decisionType: 'trace-commit-salt',
    market: { backendId: '', onChainId: null }, probabilityEstimate: 0, marketProbability: 0,
    edge: 0, previewSources: [], createdAt: new Date().toISOString(),
  }, kek);
  return { bytes: canonicalBytes({ envelope: sealed.envelope, wrappedKey: sealed.wrappedKey.toString('base64') }), kid: kek.kid };
}

export function revealableSalt(stored: Buffer, kid: string | null): Buffer {
  if (!kid) {
    throw new AppError(500, 'TRACE_COMMIT_SALT_UNENCRYPTED', 'Refusing to reveal a trace commitment with an unencrypted salt');
  }
  const value = JSON.parse(stored.toString('utf8')) as { envelope: TraceEnvelopeV1; wrappedKey: string };
  const key = unwrapKey(Buffer.from(value.wrappedKey, 'base64'), kid);
  return openTrace(value.envelope, key);
}
