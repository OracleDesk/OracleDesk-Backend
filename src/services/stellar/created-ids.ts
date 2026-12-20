import { CONTRACTS } from '../../config/contracts';
import { AppError } from '../../middlewares/error.middleware';
import { readContractEvents } from './tx-inspect';

export class CreatedIdUnresolvedError extends AppError {
  constructor(kind: string, details: Record<string, unknown>) {
    super(502, 'CREATED_ID_UNRESOLVED', `${kind}: created id not found in transaction events`, details);
  }
}

function eventId(response: unknown, contractId: string, names: string[], field: string, match: (data: Record<string, any>) => boolean): bigint | null {
  if (!response) return null;
  try {
    const events = readContractEvents(response as any).filter((event) =>
      event.contractId === contractId && event.name != null && names.includes(event.name) && match(event.data),
    );
    if (events.length !== 1) return null;
    const value = events[0].data[field];
    return value == null ? null : BigInt(value);
  } catch {
    return null;
  }
}

export function createdMarketIdFrom(response: unknown, creator?: string): bigint | null {
  return eventId(response, CONTRACTS.marketCore, ['MarketCreated', 'market_created'], 'market_id',
    (data) => !creator || String(data.creator).toUpperCase() === creator.toUpperCase());
}

export function publishedTraceIdFrom(response: unknown, match: { marketId?: bigint; agent?: string } = {}): bigint | null {
  return eventId(response, CONTRACTS.reasoningRegistry, ['TracePublished', 'trace_published'], 'trace_id', (data) =>
    (match.marketId === undefined || BigInt(data.market_id) === match.marketId) &&
    (!match.agent || String(data.agent).toUpperCase() === match.agent.toUpperCase()));
}

export async function resolveCreatedId(
  kind: 'market' | 'trace',
  input: { confirmedTx?: unknown; txHashes: string[]; db: any; match?: { creator?: string; marketId?: bigint; agent?: string } },
): Promise<bigint | null> {
  const fromResponse = kind === 'market'
    ? createdMarketIdFrom(input.confirmedTx, input.match?.creator)
    : publishedTraceIdFrom(input.confirmedTx, input.match);
  if (fromResponse !== null) return fromResponse;
  if (!input.txHashes.length) return null;
  const rows = await input.db.chainEvent.findMany({
    where: { contractName: kind === 'market' ? 'marketCore' : 'reasoningRegistry',
      eventName: kind === 'market' ? { in: ['MarketCreated', 'market_created'] } : { in: ['TracePublished', 'trace_published'] },
      txHash: { in: input.txHashes } },
    select: { params: true },
  });
  const found: bigint[] = [];
  for (const row of rows) {
    const data = row.params as Record<string, any>;
    if (kind === 'market' && input.match?.creator && String(data.creator).toUpperCase() !== input.match.creator.toUpperCase()) continue;
    if (kind === 'trace' && input.match?.marketId !== undefined && BigInt(data.market_id) !== input.match.marketId) continue;
    if (kind === 'trace' && input.match?.agent && String(data.agent).toUpperCase() !== input.match.agent.toUpperCase()) continue;
    if (data[kind === 'market' ? 'market_id' : 'trace_id'] != null) found.push(BigInt(data[kind === 'market' ? 'market_id' : 'trace_id']));
  }
  return found.length === 1 ? found[0] : null;
}
