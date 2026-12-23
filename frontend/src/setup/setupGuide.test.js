import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rememberSetupGuide, shouldOpenSetupGuide, turbifyAccount } from './setupGuide.js';

const inbox = { id: 'a1' };

describe('when the guided setup opens', () => {
  beforeEach(() => {
    const saved = new Map();
    globalThis.localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) };
  });

  test('for a new user, but not for someone who already has inboxes', () => {
    assert.equal(shouldOpenSetupGuide('u1', []), true);
    assert.equal(shouldOpenSetupGuide('u1', [inbox]), false);
  });

  test('again after a reload part-way through, until it is closed', () => {
    rememberSetupGuide('u1', true);
    assert.equal(shouldOpenSetupGuide('u1', [inbox]), true);
    rememberSetupGuide('u1', false);
    assert.equal(shouldOpenSetupGuide('u1', [inbox]), false);
    assert.equal(shouldOpenSetupGuide('u1', []), false);
  });

  test('one person closing it does not hide it from the next on the same computer', () => {
    rememberSetupGuide('u1', false);
    assert.equal(shouldOpenSetupGuide('u2', []), true);
  });
});

test('a pasted Turbify app password loses its spaces, and the address is the login', () => {
  const account = turbifyAccount({ name: ' ', email: ' sales@shop.test ', password: 'abcd efgh ijkl mnop ' }, []);
  assert.equal(account.auth_pass, 'abcdefghijklmnop');
  assert.equal(account.auth_user, 'sales@shop.test');
  assert.equal(account.name, 'sales@shop.test');
});
