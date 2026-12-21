import { test } from 'node:test';
import assert from 'node:assert';
import { adjustStock, getStock, setStock } from '../stock.ts';

test('concurrent stock updates are both applied', async () => {
  setStock('widget', 100);
  await Promise.all([adjustStock('widget', -3), adjustStock('widget', -4)]);
  assert.strictEqual(getStock('widget'), 93);
});
