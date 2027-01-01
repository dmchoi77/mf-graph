import { useState } from 'react';
import type { CartItem } from '@/types';

export function useCart() {
  const [items, setItems] = useState<CartItem[]>([]);
  return { items, add: (item: CartItem) => setItems([...items, item]) };
}
