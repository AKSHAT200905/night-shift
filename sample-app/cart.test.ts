import { test } from 'node:test';
import assert from 'node:assert';
import { addItem, removeItem, applyDiscount, calculateTotal } from './cart.ts';

test('cart operations', () => {
  addItem({ name: 'apple', price: 10 });
  addItem({ name: 'banana', price: 20 });
  assert.strictEqual(calculateTotal(), 30);
  
  applyDiscount(10);
  assert.strictEqual(calculateTotal(), 27);
  
  removeItem('apple');
  assert.strictEqual(calculateTotal(), 18);
});
