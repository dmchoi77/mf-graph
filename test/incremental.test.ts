import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Checker, checkRemote } from '../src/check.ts';
import type { Overlay } from '../src/files.ts';

const shop = join(import.meta.dirname, '../fixtures/shop');

function edit(...edits: [file: string, from: string, to: string][]): Overlay {
  const overlay = new Map<string, string | undefined>();
  for (const [file, from, to] of edits) {
    const path = join(shop, file);
    const text = overlay.get(path) ?? readFileSync(path, 'utf8');
    assert.ok(text.includes(from), `'${from}' is not in ${file}`);
    overlay.set(path, text.replaceAll(from, to));
  }
  return overlay;
}

const isolated: [string, string, string] = ['shell/tsconfig.json', '"strict": false', '"strict": false, "isolatedModules": true'];
const steps: [name: string, edits: [string, string, string][]][] = [
  ['no changes', []],
  ['prop renamed', [['cart/src/Button.tsx', 'label', 'text']]],
  ['one host fixed', [['cart/src/Button.tsx', 'label', 'text'], ['shell/src/Header.tsx', 'label', 'text']]],
  ['reverted', []],
  ['internal type changed', [['cart/src/types.ts', 'price', 'amount']]],
  ['expose removed', [['cart/module-federation.config.ts', "'./Button': './src/Button',", '']]],
  ['expose restored and signature changed', [['cart/src/formatPrice.ts', 'price: number', 'price: number, currency: string']]],
  ['host tsconfig changed', [isolated, ['cart/src/Button.tsx', 'label', 'text']]],
  ['reverted with isolatedModules', [isolated]],
  ['changed again with isolatedModules', [isolated, ['cart/src/Button.tsx', 'label', 'title']]],
  ['remote import removed from host', [['shell/src/remotes.ts', "import('cart/Button')", "import('./Local')"], ['cart/src/Button.tsx', 'label', 'text']]],
  ['reverted at the end', []],
];

test('gives the same result when reusing previous results as when checking from scratch', () => {
  const checker = new Checker(shop);
  checker.check('cart', new Map());
  let previousConfig = '';
  for (const [name, edits] of steps) {
    const current = edit(...edits);
    const config = JSON.stringify(edits.filter(([file]) => /config/.test(file)));
    const apps = checker.apps(current, config === previousConfig);
    previousConfig = config;
    assert.deepEqual(checker.check('cart', new Map(), { current, apps }), checkRemote(shop, 'cart', new Map(), current), name);
  }
});

test('skips type checking and only finds uses when the public types are the same', () => {
  const current = edit(['cart/src/formatPrice.ts', ' KRW', ' USD']);
  const full = checkRemote(shop, 'cart', new Map(), current);
  const skipped = new Checker(shop).check('cart', new Map(), { current, skipUnchanged: true });
  const lines = (report: typeof full) => report.hosts.flatMap((host) => host.usages.map((u) => `${u.file}:${u.line}:${u.expose}`)).sort();
  assert.deepEqual(lines(skipped), lines(full));
  assert.ok(skipped.hosts.every((host) => host.usages.every((usage) => usage.checked === undefined)));

  const broken = new Checker(shop).check('cart', new Map(), { current: edit(['cart/src/Button.tsx', 'label', 'text']), skipUnchanged: true });
  assert.equal(broken.hosts.flatMap((host) => host.breakages).length, 2);
});

test('marks only exposes whose public types changed as changed', () => {
  const changed = (...edits: Parameters<typeof edit>) =>
    checkRemote(shop, 'cart', new Map(), edit(...edits)).exposes.filter((expose) => expose.changed).map(({ key }) => key);
  assert.deepEqual(changed(['cart/src/Button.tsx', 'label', 'text']), ['Button']);
  assert.deepEqual(changed(['cart/src/types.ts', 'price', 'amount']), ['useCart']);
  assert.deepEqual(changed(['cart/src/formatPrice.ts', ' KRW', ' USD']), []);
});
