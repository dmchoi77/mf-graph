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
    assert.ok(text.includes(from), `${file}에 '${from}'이 없음`);
    overlay.set(path, text.replaceAll(from, to));
  }
  return overlay;
}

const isolated: [string, string, string] = ['shell/tsconfig.json', '"strict": false', '"strict": false, "isolatedModules": true'];
const steps: [name: string, edits: [string, string, string][]][] = [
  ['변경 없음', []],
  ['prop 이름 변경', [['cart/src/Button.tsx', 'label', 'text']]],
  ['host 한 곳을 고침', [['cart/src/Button.tsx', 'label', 'text'], ['shell/src/Header.tsx', 'label', 'text']]],
  ['되돌림', []],
  ['내부 타입 변경', [['cart/src/types.ts', 'price', 'amount']]],
  ['expose 삭제', [['cart/module-federation.config.ts', "'./Button': './src/Button',", '']]],
  ['expose 복구와 시그니처 변경', [['cart/src/formatPrice.ts', 'price: number', 'price: number, currency: string']]],
  ['host tsconfig 변경', [isolated, ['cart/src/Button.tsx', 'label', 'text']]],
  ['isolatedModules에서 되돌림', [isolated]],
  ['isolatedModules에서 다시 변경', [isolated, ['cart/src/Button.tsx', 'label', 'title']]],
  ['host에서 remote import 제거', [['shell/src/remotes.ts', "import('cart/Button')", "import('./Local')"], ['cart/src/Button.tsx', 'label', 'text']]],
  ['마지막 되돌림', []],
];

test('이전 결과를 재사용해도 처음부터 검사한 결과와 같다', () => {
  const checker = new Checker(shop);
  checker.check('cart', new Map(), { prepare: true });
  let previousConfig = '';
  for (const [name, edits] of steps) {
    const current = edit(...edits);
    const config = JSON.stringify(edits.filter(([file]) => /config/.test(file)));
    const apps = checker.apps(current, config === previousConfig);
    previousConfig = config;
    assert.deepEqual(checker.check('cart', new Map(), { current, apps }), checkRemote(shop, 'cart', new Map(), current), name);
  }
});

test('공개 타입이 그대로면 타입 검사를 생략하고 사용처만 찾는다', () => {
  const current = edit(['cart/src/formatPrice.ts', '원', ' KRW']);
  const full = checkRemote(shop, 'cart', new Map(), current);
  const skipped = new Checker(shop).check('cart', new Map(), { current, skipUnchanged: true });
  const lines = (report: typeof full) => report.hosts.flatMap((host) => host.usages.map((u) => `${u.file}:${u.line}:${u.expose}`)).sort();
  assert.deepEqual(lines(skipped), lines(full));
  assert.ok(skipped.hosts.every((host) => host.usages.every((usage) => usage.checked === undefined)));

  const broken = new Checker(shop).check('cart', new Map(), { current: edit(['cart/src/Button.tsx', 'label', 'text']), skipUnchanged: true });
  assert.equal(broken.hosts.flatMap((host) => host.breakages).length, 2);
});

test('공개 타입이 바뀐 expose만 changed로 표시한다', () => {
  const changed = (...edits: Parameters<typeof edit>) =>
    checkRemote(shop, 'cart', new Map(), edit(...edits)).exposes.filter((expose) => expose.changed).map(({ key }) => key);
  assert.deepEqual(changed(['cart/src/Button.tsx', 'label', 'text']), ['Button']);
  assert.deepEqual(changed(['cart/src/types.ts', 'price', 'amount']), ['useCart']);
  assert.deepEqual(changed(['cart/src/formatPrice.ts', '원', ' KRW']), []);
});
