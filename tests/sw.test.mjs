import test from 'node:test';
import assert from 'node:assert/strict';
import { expected } from '../tools/stamp.mjs';
test('la version du cache est à jour (sinon : npm run stamp)', () => {
  const { version, current } = expected();
  assert.equal(current, version);
});
