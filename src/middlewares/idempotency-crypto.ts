import crypto from 'node:crypto';
import { previousSecret, secret } from '../config/secrets';

/**
 * AES-256-GCM sealing for stored idempotent responses (#477). The key is the
 * IDEMPOTENCY_ENCRYPTION_KEY secret (32 bytes, base64); the previous value is
 * still accepted for opening so a rotation does not strand live rows.
 */
export const SEALED_FORMAT = 'v1-aes256gcm';

export interface Sealed {
  ciphertext: Buffer;
  nonce: Buffer;
  keyId: string;
}

export class IdempotencyKeyRotatedError extends Error {
  constructor() {
    super('The key that sealed this response is no longer available');
    this.name = 'IdempotencyKeyRotatedError';
  }
}

function keyFrom(b64: string): { key: Buffer; id: string } {
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('IDEMPOTENCY_ENCRYPTION_KEY must be 32 bytes base64');
  return { key, id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) };
}

/** True when a valid key is loaded; without one the middleware keeps its legacy behaviour. */
export function encryptionConfigured(): boolean {
  try {
    const current = secret('IDEMPOTENCY_ENCRYPTION_KEY');
    if (!current) return false;
    keyFrom(current);
    return true;
  } catch {
    // Secrets not initialised yet, or the key is malformed.
    return false;
  }
}

export function sealResponse(plaintext: Buffer, aad: Buffer): Sealed {
  const { key, id } = keyFrom(secret('IDEMPOTENCY_ENCRYPTION_KEY'));
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: ct, nonce, keyId: id };
}

export function openResponse(sealed: Sealed, aad: Buffer): Buffer {
  const candidates = [secret('IDEMPOTENCY_ENCRYPTION_KEY'), previousSecret('IDEMPOTENCY_ENCRYPTION_KEY')]
    .filter((v): v is string => Boolean(v));
  const match = candidates.map(keyFrom).find((k) => k.id === sealed.keyId);
  if (!match) throw new IdempotencyKeyRotatedError();
  const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', match.key, sealed.nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.ciphertext.subarray(0, sealed.ciphertext.length - 16)), decipher.final()]);
}
