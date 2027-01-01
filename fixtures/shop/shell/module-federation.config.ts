import { createModuleFederationConfig } from '@module-federation/enhanced';

const cartUrl = process.env.CART_URL ?? 'http://localhost:3001';

export default createModuleFederationConfig({
  name: 'shell',
  remotes: { cart: `cart@${cartUrl}/mf-manifest.json` },
});
