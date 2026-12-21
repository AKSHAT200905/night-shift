import { test } from 'node:test';
import assert from 'node:assert';
import { lookupAll } from '../lookup.ts';

test('lookups are returned in input order', async () => {
  const products = await lookupAll(['kettle', 'toaster', 'blender']);
  assert.deepStrictEqual(
    products.map(p => p.id),
    ['kettle', 'toaster', 'blender'],
  );
});
