export default {
  name: 'admin',
  remotes: {
    shop_cart: { name: 'cart', entry: 'http://localhost:3001/remoteEntry.js' },
  },
};
