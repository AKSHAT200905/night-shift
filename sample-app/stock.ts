import { networkDelay } from './network.ts';

const levels = new Map<string, number>();

export function setStock(sku: string, quantity: number) {
  levels.set(sku, quantity);
}

export function getStock(sku: string): number {
  return levels.get(sku) ?? 0;
}

const queues = new Map<string, Promise<void>>();

export function adjustStock(sku: string, delta: number): Promise<void> {
  const prev = queues.get(sku) ?? Promise.resolve();
  const run = prev.then(async () => {
    await networkDelay(0, 20);
    const current = getStock(sku);
    await networkDelay(1, 4);
    levels.set(sku, current + delta);
  });
  const tail = run.catch(() => {});
  queues.set(sku, tail);
  return run;
}
