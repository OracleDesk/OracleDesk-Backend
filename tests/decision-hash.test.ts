import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionHashBuy, decisionHashSell } from '../src/lib/decision-hash';

test('decision hashes match treasury contract golden vectors', () => {
  assert.equal(decisionHashBuy({ marketId: 7n, outcome: 'YES', collateral: 1000n, bound: 900n, limitPriceBps: 6000, deadline: 100n }).toString('hex'), '715c6f5e16d59a6567df9f666a3ee93237a36b4d86baa8a04e927b32f93f392d');
  assert.equal(decisionHashSell({ marketId: 7n, outcome: 'NO', collateral: 900n, bound: 1000n, limitPriceBps: 4000, deadline: 100n }).toString('hex'), '46729b70575b48c7910a7dfbe68620f7aac6f123d2550ee9fa4a7338881a3311');
});

test('decision amount encoder rejects negative values', () => {
  assert.throws(() => decisionHashBuy({ marketId: 1n, outcome: 'YES', collateral: -1n, bound: 1n, limitPriceBps: 1, deadline: 1n }), RangeError);
});
