import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { Checker, checkRemote } from '../src/check.ts';
import { typeChanges, type Contract } from '../src/contract.ts';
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

test('shows how the public types of changed exposes differ, by file', () => {
  const config = 'cart/module-federation.config.ts';
  const source = readFileSync(join(shop, 'cart/src/Button.tsx'), 'utf8');
  const changes = (edits: Parameters<typeof edit>, files: Record<string, string | undefined> = {}) => {
    const current = new Map([...edit(...edits), ...Object.entries(files).map(([file, text]) => [join(shop, file), text] as const)]);
    return (checkRemote(shop, 'cart', new Map(), current).changes ?? []).map(({ file, movedFrom, isDeleted, exposes, lines }) =>
      [file, ...(movedFrom ? [movedFrom] : [])].map((path) => path.slice(shop.length + 1)).join(' < ') + `${isDeleted ? ' (deleted)' : ''} ${exposes}: ${lines.filter((line) => /^[+-]/.test(line)).join('|')}`);
  };
  assert.deepEqual(changes([['cart/src/Button.tsx', 'label: string', 'text: string']]), ['cart/src/Button.tsx Button: -    label: string;|+    text: string;']);
  assert.deepEqual(changes([['cart/src/formatPrice.ts', ' KRW', ' USD']]), []);
  // A file that several exposes refer to is listed once.
  const shared = ['cart/src/formatPrice.ts', 'export function', "export type { CartItem } from './types';\nexport function"] satisfies [string, string, string];
  const both = changes([shared, ['cart/src/types.ts', 'price: number', 'amount: number']]);
  assert.deepEqual(both.filter((change) => change.startsWith('cart/src/types.ts')), ['cart/src/types.ts useCart,formatPrice: -    price: number;|+    amount: number;']);
  // An expose that was only moved, and one that now points to a file that re-exports the old one.
  assert.deepEqual(changes([[config, './src/Button', './src/Btn']], { 'cart/src/Btn.tsx': source, 'cart/src/Button.tsx': undefined }), ['cart/src/Btn.tsx < cart/src/Button.tsx Button: ']);
  assert.deepEqual(changes([[config, './src/Button', './src/index']], { 'cart/src/index.ts': "export * from './Button';\n" }), ["cart/src/index.ts Button: +export * from './Button';"]);
  // A new expose of a file that is already exposed
  assert.match(changes([[config, "'./useCart'", "'./Price': './src/formatPrice.ts', './useCart'"]])[0]!, /^cart\/src\/formatPrice\.ts Price: \+export/);
  // A file whose types moved into the expose
  const inlined = { 'cart/src/types.ts': undefined, 'cart/src/useCart.ts': 'export declare function useCart(): { items: { id: string }[] };\n' };
  assert.ok(changes([], inlined).some((change) => change.startsWith('cart/src/types.ts (deleted) useCart: -export interface CartItem {')));
});

test('keeps type changes in large files short and exact', () => {
  const contract = (lines: string[], keys = ['a']): Contract => ({
    entries: new Map(keys.map((key) => [key, '/a.ts.mf-contract.d.ts'])), files: new Map([['/a.ts.mf-contract.d.ts', `${lines.join('\n')}\n`]]), untyped: new Set(), resolve: () => undefined,
  });
  const lines = (count: number, edits: Record<number, string> = {}) => Array.from({ length: count }, (_, index) => edits[index] ?? `line ${index}`);
  const diff = (before: string[], after: string[]) => typeChanges(contract(before), contract(after), ['a'], ts.sys)[0]!.lines;
  assert.deepEqual(diff(lines(2500), lines(2500, { 1: 'x', 2400: 'y' })), [' line 0', '-line 1', '+x', ' line 2', ' line 3', '', ' line 2398', ' line 2399', '-line 2400', '+y', ' line 2401', ' line 2402']);
  assert.deepEqual(diff(lines(200_000), lines(200_000, { 1: 'x' })), [' line 0', '-line 1', '+x', ' line 2', ' line 3']);
  const replaced = diff(lines(3000), lines(3000).map((line) => `new ${line}`));
  assert.deepEqual([replaced.length, replaced.filter((line) => line.startsWith('-')).length, replaced.filter((line) => line.startsWith('+')).length], [102, 50, 50]);

  const before = contract(lines(10), ['a', 'b']);
  assert.deepEqual(typeChanges(before, contract(lines(10, { 5: 'x' }), ['a', 'b']), ['a', 'b'], ts.sys).map(({ exposes }) => exposes), [['a', 'b']]);

  // Applying the diff to the old lines gives the new ones.
  let seed = 1;
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  for (let round = 0; round < 500; round++) {
    const [old, now] = [0, 0].map(() => Array.from({ length: 1 + random(12) }, () => 'abc'[random(3)]!)) as [string[], string[]];
    if (old.join() === now.join()) continue;
    const result = diff(old, now);
    const side = (sign: string) => result.filter((line) => line[0] === ' ' || line[0] === sign).map((line) => line.slice(1)).join('');
    const [left, right] = [side('-'), side('+')];
    const isSplice = (at: number) => old.join('') === now.join('').slice(0, at) + left + now.join('').slice(at + right.length) && now.join('').slice(at, at + right.length) === right;
    assert.ok(result.includes('') || now.concat('').some((_, at) => isSplice(at)), `${old} → ${now}: ${result}`);
  }
});

test('marks only exposes whose public types changed as changed', () => {
  const changed = (...edits: Parameters<typeof edit>) =>
    checkRemote(shop, 'cart', new Map(), edit(...edits)).exposes.filter((expose) => expose.changed).map(({ key }) => key);
  assert.deepEqual(changed(['cart/src/Button.tsx', 'label', 'text']), ['Button']);
  assert.deepEqual(changed(['cart/src/types.ts', 'price', 'amount']), ['useCart']);
  assert.deepEqual(changed(['cart/src/formatPrice.ts', ' KRW', ' USD']), []);
});
