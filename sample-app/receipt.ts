import { networkDelay } from './network.ts';

export type Receipt = { orderId: string; issuedAt: number; reference: string };

export function currentSecond(): number {
  return Math.floor(Date.now() / 1000);
}

export async function issueReceipt(orderId: string): Promise<Receipt> {
  const issuedAt = currentSecond();
  await networkDelay(150, 350);
  const reference = `${orderId}-${currentSecond()}`;
  return { orderId, issuedAt, reference };
}
