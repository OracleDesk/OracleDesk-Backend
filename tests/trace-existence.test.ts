import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestEnv } from './helpers/env';

setupTestEnv();

const HASH = 'ab'.repeat(32);
const AGENT = 'GABC';

function db(indexedCount = '0') {
  return {
    chainTransaction: { findMany: async () => [] },
    $queryRaw: async (query: TemplateStringsArray) =>
      query.join('').includes('count(*)') ? [{ count: indexedCount }] : [],
  };
}

test('duplicate detection confirms only a matching unindexed registry-tail trace', async () => {
  const { findExistingPublication } = await import('../src/services/trace-existence.service');
  const result = await findExistingPublication(
    { traceId: 'trace-1', marketId: 7n, traceHash: HASH, agent: AGENT },
    {
      prisma: db() as any,
      gaps: async () => [],
      maxScan: 10,
      reader: {
        marketTraceCount: async () => 1n,
        marketTraceAt: async () => 42n,
        getOnChainTraceOrNull: async () => ({
          agent: AGENT,
          market_id: 7n,
          trace_hash: Buffer.from(HASH, 'hex'),
        }),
      } as any,
    },
  );

  assert.deepEqual(result, { kind: 'FOUND', onChainTraceId: 42n, via: 'scan' });
});

test('duplicate detection fails closed when indexer gaps or tail bounds make absence uncertain', async () => {
  const { findExistingPublication } = await import('../src/services/trace-existence.service');
  const input = { traceId: 'trace-1', marketId: 7n, traceHash: HASH, agent: AGENT };
  const reader = {
    marketTraceCount: async () => 5n,
    marketTraceAt: async () => 42n,
    getOnChainTraceOrNull: async () => null,
  } as any;

  const withGap = await findExistingPublication(input, {
    prisma: db() as any,
    gaps: async () => [{ fromLedger: 1, toLedger: 2 }] as any,
    reader,
  });
  assert.deepEqual(withGap, { kind: 'UNKNOWN', reason: 'indexer_gap' });

  const oversizedTail = await findExistingPublication(input, {
    prisma: db() as any,
    gaps: async () => [],
    reader,
    maxScan: 2,
  });
  assert.deepEqual(oversizedTail, { kind: 'UNKNOWN', reason: 'tail_too_long' });
});
