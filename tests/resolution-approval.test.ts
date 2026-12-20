import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestEnv } from './helpers/env';

setupTestEnv();

const BASE_INPUT = {
  enabled: true,
  isSigner: true,
  timeline: { resolutionDeadline: 200n, nextAction: 'await_proposal' as const },
  closed: true,
  closeTime: 100n,
  evaluation: { outcome: 'YES' as const, confidence: 0.95, evidenceHash: 'ab'.repeat(32) },
  marketValueRaw: 1n,
  highValueRaw: 100n,
  minConfidence: 0.8,
  agentPosition: 0n,
  paused: false,
  journal: null,
  review: null,
};

test('automatic resolution attests only closed, confident, evidence-backed evaluations', async () => {
  const { decideApproval } = await import('../src/services/resolution-approval.service');

  assert.deepEqual(decideApproval({ ...BASE_INPUT, closed: false }), { action: 'WAIT', until: 100n });
  assert.deepEqual(decideApproval({ ...BASE_INPUT, evaluation: { outcome: 'YES', confidence: 0.95 } }), {
    action: 'ESCALATE',
    reason: 'invalid_evaluation',
  });
  assert.deepEqual(decideApproval({ ...BASE_INPUT, evaluation: { ...BASE_INPUT.evaluation, confidence: 0.7 } }), {
    action: 'ESCALATE',
    reason: 'low_confidence',
  });
  assert.deepEqual(decideApproval(BASE_INPUT), {
    action: 'ATTEST',
    outcome: 'YES',
    confidence: 0.95,
    evidenceHash: 'ab'.repeat(32),
  });
});

test('automatic resolution finalizes only after an agreeing review', async () => {
  const { decideApproval } = await import('../src/services/resolution-approval.service');
  const input = {
    ...BASE_INPUT,
    timeline: { resolutionDeadline: 200n, nextAction: 'finalizable' as const },
  };

  assert.deepEqual(decideApproval({ ...input, review: { verdict: 'DISAGREE' } }), {
    action: 'ESCALATE',
    reason: 'window_disputed',
  });
  assert.deepEqual(decideApproval({ ...input, review: { verdict: 'AGREE' } }), { action: 'FINALIZE' });
});
