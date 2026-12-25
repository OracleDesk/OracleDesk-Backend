import { MuxedAccount, StrKey } from '@stellar/stellar-sdk';

/**
 * Normalises a wallet address into one rate-limit bucket key (#481): G... and C...
 * addresses are used as they are, an M... muxed address maps to its base G...
 * account so muxed sub-ids cannot mint new buckets. Anything that is not a valid
 * address returns null, so the wallet limiter skips the request and only the
 * per-IP limiter applies.
 */
export function normalizeWalletKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  if (!value) return null;
  try {
    if (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value)) return value;
    if (StrKey.isValidMed25519PublicKey(value)) {
      return MuxedAccount.fromAddress(value, '0').baseAccount().accountId();
    }
  } catch {
    return null;
  }
  return null;
}
