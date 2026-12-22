import { AsyncLocalStorage } from 'node:async_hooks';
import { networkDelay } from './network.ts';

export type CartLine = { sku: string; price: number };

const store = new AsyncLocalStorage<{ lines: CartLine[] }>();

function current() {
  let c = store.getStore();
  if (!c) {
    c = { lines: [] };
    store.enterWith(c);
  }
  return c;
}

export function resetCart() {
  store.enterWith({ lines: [] });
}

export async function addLine(line: CartLine) {
  await networkDelay(1, 8);
  current().lines.push(line);
}

export function cartSkus(): string[] {
  return current().lines.map(l => l.sku);
}

export function cartTotal(): number {
  return current().lines.reduce((sum, l) => sum + l.price, 0);
}
