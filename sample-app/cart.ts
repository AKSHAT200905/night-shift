export type Item = { name: string; price: number };

let items: Item[] = [];
let discount: number = 0;

export function addItem(item: Item) {
  items.push(item);
}

export function removeItem(name: string) {
  items = items.filter(i => i.name !== name);
}

export function applyDiscount(percent: number) {
  discount = percent;
}

export function calculateTotal(): number {
  const subtotal = items.reduce((sum, i) => sum + i.price, 0);
  return subtotal * (1 - discount / 100);
}
