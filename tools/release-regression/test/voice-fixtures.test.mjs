import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureDatabase, manualScenario } from '../voice-matrix.mjs';
import { policy } from '../policy.mjs';
test('only isolated explicitly named local databases permit voice fixture changes', () => {
  const value = 'postgresql://postgres@127.0.0.1:55446/spashtai_regression_voice';
  assert.equal(fixtureDatabase(value), value);
  for (const url of ['postgresql://postgres@prod/spashtai_regression_voice', 'postgresql://postgres@localhost/spashtai', 'https://localhost/spashtai_regression_voice']) assert.throws(() => fixtureDatabase(url));
});
test('manual organization practice is tested with conversation disabled; all other cases enabled', () => {
  assert.deepEqual(policy.scenarios.filter(manualScenario), ['manual-interview']);
});
