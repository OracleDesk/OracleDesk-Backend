import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setupTestEnv } from './helpers/env';

setupTestEnv();

const testKek = randomBytes(32);
process.env.TRACE_KEKS = JSON.stringify({ 'test-kek': testKek.toString('base64') });
process.env.TRACE_KEK_ACTIVE = 'test-kek';

test('trace commitment matches the contract test vector', async () => {
  const { traceCommitment } = await import('../src/lib/trace-commitment');
  const commitment = traceCommitment(Buffer.alloc(32, 0x07), Buffer.alloc(32, 0x09));
  assert.equal(commitment.toString('hex'), '50a630b83f3b4e9c444265cc6af2a094bff7e3848a334f0167fb549d6ca7ee52');
});

test('trace salts are KEK-encrypted at rest and reject plaintext reveal', async () => {
  const { persistableSalt, revealableSalt } = await import('../src/lib/trace-commitment');
  const salt = randomBytes(32);
  const stored = persistableSalt(salt, 'trace-test');

  assert.equal(stored.kid, 'test-kek');
  assert.notDeepEqual(stored.bytes, salt);
  assert.deepEqual(revealableSalt(stored.bytes, stored.kid), salt);
  assert.throws(() => revealableSalt(salt, null), /unencrypted salt/);
});
