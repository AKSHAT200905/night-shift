import { test } from 'node:test';
import assert from 'node:assert';
import { issueReceipt } from '../receipt.ts';

test('receipt reference carries the issue second', async () => {
  const receipt = await issueReceipt('order-17');
  assert.strictEqual(receipt.reference, `order-17-${receipt.issuedAt}`);
});
