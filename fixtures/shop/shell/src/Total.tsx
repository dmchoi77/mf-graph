import { formatPrice } from 'cart/formatPrice';
import { useCart } from 'cart/useCart';
import 'cart/styles';

export function Total() {
  const { items } = useCart();
  return <b>{formatPrice(items.reduce((sum, item) => sum + item.price, 0))}</b>;
}
