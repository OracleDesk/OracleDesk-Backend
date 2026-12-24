import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateOrderRisk, type RiskSnapshotView } from '../src/services/risk-gate.service';

const NOW = new Date('2026-10-18T12:00:00Z');
const limits = { capitalRaw: 10_000n, worstCaseBps: 2_000, es95Bps: 500, var99Bps: 800, maxAgeMs: 1_800_000 };

const snapshot = (over: Partial<RiskSnapshotView> = {}): RiskSnapshotView => ({
  id: 'snap',
  evaluatedAt: new Date(NOW.getTime() - 60_000),
  worstCaseRaw: 0n,
  es95Raw: 0n,
  var99Raw: 0n,
  flags: { truncated: false, unvalued: 0 },
  newestPositionAt: null,
  ...over,
});

const gate = (s: RiskSnapshotView | null, added = 0n, order = 100n) => evaluateOrderRisk(s, added, order, limits, NOW);

test('each limit clamps the order and is named', () => {
  for (const [over, binding] of [
    [{ worstCaseRaw: 1_950n }, 'WORST_CASE'],
    [{ es95Raw: 450n }, 'ES95'],
    [{ var99Raw: 750n }, 'VAR99'],
  ] as const) {
    const r = gate(snapshot(over));
    assert.ok(r.ok);
    assert.equal(r.allowedRaw, 50n);
    assert.equal(r.binding, binding);
  }
});

test('orders already placed in the cycle use up headroom, never below zero', () => {
  const free = gate(snapshot());
  assert.ok(free.ok && free.allowedRaw === 100n && free.binding === null);
  const full = gate(snapshot(), 600n);
  assert.ok(full.ok && full.allowedRaw === 0n && full.binding === 'ES95');
});

test('missing, old, outdated or degraded snapshots are refused', () => {
  const cases = [
    [null, 'missing'],
    [snapshot({ evaluatedAt: new Date(NOW.getTime() - 3_600_000) }), 'age'],
    [snapshot({ newestPositionAt: NOW }), 'positions-newer'],
    [snapshot({ flags: { truncated: true, unvalued: 0 } }), 'degraded'],
    [snapshot({ flags: { truncated: false, unvalued: 1 } }), 'degraded'],
  ] as const;
  for (const [s, detail] of cases) assert.deepEqual(gate(s), { ok: false, detail });
});
