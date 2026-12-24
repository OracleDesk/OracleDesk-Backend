import dns from 'node:dns/promises';
import net, { type LookupFunction } from 'node:net';

export interface ValidatedAddress {
  address: string;
  family: 4 | 6;
}

export type AddressClassifier = (address: string) => 'public' | 'blocked';

export class BlockedAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

export type Resolver = (hostname: string) => Promise<ValidatedAddress[]>;

const defaultResolver: Resolver = async (hostname) => {
  const answers = await dns.lookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
};

/**
 * Resolves `hostname` once and returns the addresses that passed `classify`.
 * If any answer is blocked the whole host is refused: the resolver's answer
 * order is not under our control (#419).
 */
export async function resolveAndValidate(
  hostname: string,
  classify: AddressClassifier,
  resolver: Resolver = defaultResolver,
): Promise<ValidatedAddress[]> {
  const literal = net.isIP(hostname);
  const answers: ValidatedAddress[] = literal
    ? [{ address: hostname, family: literal as 4 | 6 }]
    : await resolver(hostname);
  if (answers.length === 0) throw new BlockedAddressError('no addresses');
  if (answers.some((a) => classify(a.address) === 'blocked')) {
    throw new BlockedAddressError('private address');
  }
  return answers;
}

/**
 * A `lookup` function that only ever returns the pre-validated addresses. Pass it
 * to the socket layer so the connection uses the validated IP, not a second DNS
 * answer (DNS rebinding, #419). TLS still verifies the certificate for the
 * original hostname.
 */
export function pinnedLookup(addresses: ValidatedAddress[]): LookupFunction {
  const lookup = (
    _hostname: string,
    options: unknown,
    callback: (err: Error | null, address?: unknown, family?: number) => void,
  ) => {
    const opts = (typeof options === 'object' && options !== null ? options : {}) as {
      family?: number;
      all?: boolean;
    };
    const wanted = opts.family === 4 || opts.family === 6
      ? addresses.filter((a) => a.family === opts.family)
      : addresses;
    const list = wanted.length > 0 ? wanted : addresses;
    if (opts.all) {
      callback(null, list.map((a) => ({ address: a.address, family: a.family })));
      return;
    }
    callback(null, list[0].address, list[0].family);
  };
  return lookup as unknown as LookupFunction;
}
