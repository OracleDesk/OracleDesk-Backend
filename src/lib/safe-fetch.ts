import https from 'node:https';
import net from 'node:net';
import { AppError } from '../middlewares/error.middleware';
import {
  pinnedLookup,
  resolveAndValidate,
  type AddressClassifier,
  type Resolver,
  type ValidatedAddress,
} from './pinned-lookup';

/** Default classifier: the ranges that must never be reached from an evidence fetch. */
export function classifyAddress(address: string): 'public' | 'blocked' {
  if (net.isIP(address) === 6) {
    const a = address.toLowerCase();
    const blocked = a === '::1' || a === '::' || a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80:');
    return blocked ? 'blocked' : 'public';
  }
  const octets = address.split('.').map(Number);
  const blocked =
    octets[0] === 10 ||
    octets[0] === 127 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
  return blocked ? 'blocked' : 'public';
}

export interface EvidenceFetchOptions {
  /** Overall deadline for the whole fetch including redirects (#419). */
  deadlineMs?: number;
  /** Redirect hops allowed; each hop is re-validated. */
  maxRedirects?: number;
  classify?: AddressClassifier;
  resolver?: Resolver;
}

export interface EvidenceFetchResult {
  bytes: Buffer;
  contentType: string;
  /** The URL the bytes came from, after any redirects. */
  finalUrl: string;
}

const HOP_TIMEOUT_MS = 10_000;

function parseEvidenceUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError(400, 'INVALID_EVIDENCE_URL', 'Evidence sources must be valid URLs');
  }
  if (parsed.protocol !== 'https:') throw new AppError(400, 'INVALID_EVIDENCE_URL', 'Evidence sources must use HTTPS');
  return parsed;
}

type HopResult =
  | { kind: 'ok'; bytes: Buffer; contentType: string }
  | { kind: 'redirect'; location: string };

/**
 * One request over a socket pinned to `addresses`. `agent: false` and no proxy
 * option means HTTPS_PROXY/https_proxy are never used for evidence fetches (#419).
 */
function requestHop(url: URL, addresses: ValidatedAddress[], maxBytes: number, signal: AbortSignal): Promise<HopResult> {
  return new Promise<HopResult>((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        agent: false,
        lookup: pinnedLookup(addresses),
        headers: { accept: '*/*', 'user-agent': 'OracleDesk-EvidenceFetcher/1' },
        timeout: HOP_TIMEOUT_MS,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          resolve({ kind: 'redirect', location });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new AppError(502, 'EVIDENCE_FETCH_FAILED', 'Could not fetch evidence source', { url: url.toString() }));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            reject(new AppError(413, 'EVIDENCE_TOO_LARGE', 'Evidence source exceeds the size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const raw = String(res.headers['content-type'] ?? 'application/octet-stream');
          resolve({ kind: 'ok', bytes: Buffer.concat(chunks), contentType: raw.split(';')[0].trim() });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Fetches signer-supplied evidence (#419).
 *  - Resolves once, validates every answer, and connects to a validated IP only.
 *  - No proxy, an overall deadline, and a streaming byte cap.
 *  - Redirects are followed up to `maxRedirects`; each hop is parsed, required to
 *    be HTTPS, resolved and validated again.
 */
export async function fetchEvidenceSource(
  rawUrl: string,
  maxBytes = 2_000_000,
  opts: EvidenceFetchOptions = {},
): Promise<EvidenceFetchResult> {
  const deadlineMs = opts.deadlineMs ?? 15_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const classify = opts.classify ?? classifyAddress;
  const signal = AbortSignal.timeout(deadlineMs);
  let current = parseEvidenceUrl(rawUrl);

  for (let hop = 0; ; hop++) {
    let addresses: ValidatedAddress[];
    try {
      addresses = await resolveAndValidate(current.hostname, classify, opts.resolver);
    } catch {
      // Blocked range, lookup failure or no answers: all reported the same way.
      throw new AppError(400, 'EVIDENCE_URL_BLOCKED', 'Evidence source resolves to a private or unavailable address');
    }
    let result: HopResult;
    try {
      result = await requestHop(current, addresses, maxBytes, signal);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'EVIDENCE_FETCH_FAILED', 'Could not fetch evidence source', { url: current.toString() });
    }
    if (result.kind === 'ok') {
      return { bytes: result.bytes, contentType: result.contentType, finalUrl: current.toString() };
    }
    if (hop >= maxRedirects) {
      throw new AppError(502, 'EVIDENCE_FETCH_FAILED', 'Too many redirects', { url: rawUrl });
    }
    current = parseEvidenceUrl(new URL(result.location, current).toString());
  }
}
