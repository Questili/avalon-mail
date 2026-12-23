import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from './api.js';

test('AI is off for every screen that asks, without a request to the server', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => assert.fail('no request expected');
  try {
    assert.deepEqual(await api.ai.status(), { enabled: false });
  } finally {
    globalThis.fetch = original;
  }
});
