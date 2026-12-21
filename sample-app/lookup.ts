import { networkDelay } from './network.ts';

export type Product = { id: string; name: string };

const catalog: Record<string, { name: string; extraLatencyMs: number }> = {
  kettle: { name: 'Kettle', extraLatencyMs: 0 },
  toaster: { name: 'Toaster', extraLatencyMs: 5 },
  blender: { name: 'Blender', extraLatencyMs: 10 },
};

export async function lookupProduct(id: string): Promise<Product> {
  const entry = catalog[id];
  await networkDelay(0, 8);
  await new Promise(resolve => setTimeout(resolve, entry.extraLatencyMs));
  return { id, name: entry.name };
}

export async function lookupAll(ids: string[]): Promise<Product[]> {
  const found: Product[] = [];
  await Promise.all(
    ids.map(async id => {
      found.push(await lookupProduct(id));
    }),
  );
  return found;
}
