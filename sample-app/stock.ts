import { networkDelay } from './network.ts';

const levels = new Map<string, number>();

export function setStock(sku: string, quantity: number) {
  levels.set(sku, quantity);
}

export function getStock(sku: string): number {
  return levels.get(sku) ?? 0;
}

export async function adjustStock(sku: string, delta: number) {
  await networkDelay(0, 20);
  const current = getStock(sku);
  await networkDelay(1, 4);
  levels.set(sku, current + delta);
}
