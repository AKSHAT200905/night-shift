import { networkDelay } from './network.ts';

export type CartLine = { sku: string; price: number };

let lines: CartLine[] = [];

export function resetCart() {
  lines = [];
}

export async function addLine(line: CartLine) {
  await networkDelay(1, 8);
  lines.push(line);
}

export function cartSkus(): string[] {
  return lines.map(l => l.sku);
}

export function cartTotal(): number {
  return lines.reduce((sum, l) => sum + l.price, 0);
}
