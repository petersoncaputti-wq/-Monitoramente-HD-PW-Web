import assert from 'node:assert/strict';
import { initialTabId, loadTab } from '../src/services/apiClient.ts';
const id = 'a'.repeat(64);
let navigation = 'navigate';
let saved = id;
globalThis.window = globalThis;
globalThis.location = { hash: '', pathname: '/', search: '' };
globalThis.history = {
  replaceState(_state, _title, path) {
    assert.equal(path, '/');
    globalThis.location.hash = '';
  },
};
globalThis.sessionStorage = { getItem: () => saved };
performance.getEntriesByType = () => [{ type: navigation }];
// Uma aba nova pode receber uma cópia do sessionStorage da aba anterior.
assert.equal(initialTabId(), null);
navigation = 'reload';
assert.equal(initialTabId(), id);
saved = null;
assert.equal(initialTabId(), null);
navigation = 'back_forward';
saved = id;
assert.equal(initialTabId(), null);
navigation = 'navigate';
globalThis.location.hash = '#saml=' + id;
assert.equal(initialTabId(), id);
assert.equal(initialTabId(), null);
globalThis.fetch = async (path, options) => {
  assert.equal(path, '/api/auth/me');
  assert.equal(options.headers['X-Panel-Tab'], id);
  return Response.json({ remainingMs: 0 });
};
await assert.rejects(loadTab(id), /expirada/);
console.log('Login SAML, nova aba, histórico, reload e expiração OK');
