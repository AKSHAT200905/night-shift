import { randomInt } from 'node:crypto';

export function networkDelay(minMs: number, maxMs: number): Promise<void> {
  const ms = randomInt(minMs, maxMs + 1);
  return new Promise(resolve => setTimeout(resolve, ms));
}
