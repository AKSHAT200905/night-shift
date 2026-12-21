import { describe, it } from 'node:test';
import assert from 'node:assert';
import { addLine, cartSkus, cartTotal, resetCart } from '../shared-cart.ts';
import { networkDelay } from '../network.ts';

describe('carts of two customers', { concurrency: true }, () => {
  it('first customer sees only their own lines', async () => {
    await networkDelay(0, 80);
    resetCart();
    await addLine({ sku: 'apple', price: 10 });
    await addLine({ sku: 'banana', price: 20 });
    assert.deepStrictEqual(cartSkus(), ['apple', 'banana']);
    assert.strictEqual(cartTotal(), 30);
  });

  it('second customer sees only their own lines', async () => {
    await networkDelay(0, 80);
    resetCart();
    await addLine({ sku: 'cherry', price: 5 });
    await addLine({ sku: 'durian', price: 15 });
    assert.deepStrictEqual(cartSkus(), ['cherry', 'durian']);
    assert.strictEqual(cartTotal(), 20);
  });
});
