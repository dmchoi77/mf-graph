import { createModuleFederationConfig } from '@module-federation/enhanced';

export default createModuleFederationConfig({
  name: 'cart',
  filename: 'remoteEntry.js',
  exposes: {
    './Button': './src/Button',
    './useCart': './src/useCart.ts',
    './formatPrice': { import: './src/formatPrice.ts' },
    './styles': './src/styles.css',
  },
  shared: { react: { singleton: true } },
});
