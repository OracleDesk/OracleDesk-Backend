import test from 'node:test';
import assert from 'node:assert/strict';
import { modeAllows, METHOD_OPS } from '../src/services/treasury-gate.service';

test('treasury mode matrix allows reductions while halted or unwinding, but not opens', () => {
  assert.equal(modeAllows('Normal', 'AgentOpen'), true);
  assert.equal(modeAllows('AgentsHalted', 'AgentOpen'), false);
  assert.equal(modeAllows('AgentsHalted', 'AgentReduce'), true);
  assert.equal(modeAllows('Unwinding', 'AgentOpen'), false);
  assert.equal(modeAllows('Unwinding', 'AgentReduce'), true);
  assert.equal(modeAllows('Emergency', 'AgentReduce'), false);
  assert.equal(modeAllows('Emergency', 'AgentSettle'), true);
});

test('treasury trade wrappers have mode and role rules', () => {
  for (const method of ['agent_create_market', 'agent_buy', 'agent_buy_traced', 'agent_sell', 'agent_sell_traced', 'close_trade']) {
    assert.ok(METHOD_OPS[method], `missing treasury gate rule for ${method}`);
  }
});
