import { loadRemote } from '@module-federation/runtime';

export async function typedPrice() {
  const mod = await loadRemote<typeof import('shop_cart/formatPrice')>('shop_cart/formatPrice');
  return mod?.formatPrice(1000);
}

export const untypedPrice = () => loadRemote('shop_cart/formatPrice');
