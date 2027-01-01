import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { Checker, checkRemote } from '../src/check.ts';

const project = join(import.meta.dirname, '..');
const shop = join(project, 'fixtures/shop');

type Edit = [file: string, from: string, to: string] | [file: string, deleted: undefined];

/** 디스크의 예제를 수정 전, edits를 적용한 것을 수정 후로 본다. */
function check(...edits: Edit[]) {
  const current = new Map<string, string | undefined>();
  for (const [file, from, to] of edits) {
    const path = join(shop, file);
    if (from === undefined) {
      current.set(path, undefined);
      continue;
    }
    const text = current.get(path) ?? readFileSync(path, 'utf8');
    assert.ok(text.includes(from), `${file}에 '${from}'이 없음`);
    current.set(path, text.replaceAll(from, to));
  }
  return checkRemote(shop, 'cart', new Map(), current);
}
const broken = (report: ReturnType<typeof check>) =>
  report.hosts.flatMap((host) => host.breakages.map(({ file, line }) => `${relative(shop, file)}:${line}`)).sort();

test('변경이 없으면 기존 오류가 있어도 아무것도 보고하지 않는다', () => {
  assert.deepEqual(broken(check()), []);
});

test('사용처와 검사하지 못한 곳을 구분한다', () => {
  const usages = check().hosts.flatMap((host) =>
    host.usages.map((u) => `${relative(shop, u.file)}:${u.line} ${u.expose}${u.checked ? '' : ' (미검사)'}`),
  );
  assert.deepEqual(usages.sort(), [
    'admin/src/Cart.tsx:1 Button',
    'admin/src/price.ts:4 formatPrice',
    'admin/src/price.ts:8 formatPrice (미검사)',
    'shell/src/Total.tsx:1 formatPrice',
    'shell/src/Total.tsx:2 useCart',
    'shell/src/Total.tsx:3 styles (미검사)',
    'shell/src/remotes.ts:3 Button',
  ]);
});

test('prop 이름을 바꾸면 lazy 래퍼를 거친 사용처까지 잡는다', () => {
  assert.deepEqual(broken(check(['cart/src/Button.tsx', 'label', 'text'])), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('필수 prop을 추가하면 잡는다', () => {
  const report = check(['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size: number;']);
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('선택 prop 추가와 내부 구현 변경은 보고하지 않는다', () => {
  const report = check(
    ['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size?: number;'],
    ['cart/src/formatPrice.ts', '원', ' KRW'],
  );
  assert.deepEqual(broken(report), []);
});

test('경로 alias로 가져온 내부 타입이 바뀌어도 잡는다', () => {
  assert.deepEqual(broken(check(['cart/src/types.ts', 'price', 'amount'])), ['shell/src/Total.tsx:7']);
});

test('타입을 지정한 loadRemote도 검사한다', () => {
  const report = check(['cart/src/formatPrice.ts', 'price: number', 'price: number, currency: string']);
  assert.deepEqual(broken(report), ['admin/src/price.ts:5', 'shell/src/Total.tsx:7']);
});

test('expose 이름을 바꾸면 타입 없는 loadRemote까지 잡는다', () => {
  const report = check(['cart/module-federation.config.ts', './formatPrice\'', './price\'']);
  assert.deepEqual(broken(report), ['admin/src/price.ts:4', 'admin/src/price.ts:8', 'shell/src/Total.tsx:1']);
});

test('expose된 파일을 지우면 잡는다', () => {
  assert.deepEqual(broken(check(['cart/src/Button.tsx', undefined])), ['admin/src/Cart.tsx:1', 'shell/src/remotes.ts:3']);
});

test('host를 함께 고치면 고친 곳은 보고하지 않는다', () => {
  const report = check(['cart/src/Button.tsx', 'label', 'text'], ['shell/src/Header.tsx', 'label', 'text']);
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3']);
});

test('remotes의 external 표기도 읽는다', () => {
  const report = check(
    ['admin/module-federation.config.ts', "name: 'cart', entry: '", "external: 'cart@"],
    ['cart/src/Button.tsx', 'label', 'text'],
  );
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('exposes를 정적으로 읽지 못하면 삭제로 오해하지 않고 경고만 한다', () => {
  const report = check(['cart/module-federation.config.ts', "'./Button': './src/Button'", '...getExposes()']);
  assert.deepEqual(broken(report), []);
  assert.ok(report.warnings.some((warning) => warning.includes('getExposes')));
});

test('remote import에 붙은 @ts-ignore가 불일치를 숨기지 못한다', () => {
  const typed = ['shell/src/remotes.ts', "lazy(() => import('cart/Button'))", `lazy<(props: { label: string }) => any>(() =>
  // @ts-ignore 타입 파일이 없을 때를 위한 주석
  import('cart/Button'))`] satisfies Edit;
  assert.deepEqual(broken(check(typed)), []);
  assert.deepEqual(broken(check(typed, ['cart/src/Button.tsx', 'label', 'text'])), ['admin/src/Cart.tsx:3', 'shell/src/remotes.ts:5']);
});

test('깨진 원인을 한 줄로 요약한다', () => {
  const reasons = (...edits: Edit[]) => [...new Set(check(...edits).hosts.flatMap((host) => host.breakages.map(({ summary }) => summary)))];
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label', 'text']), ['없어진 속성: label']);
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size: number;']), ['빠진 필수 속성: size']);
  assert.deepEqual(reasons(['cart/src/types.ts', 'price', 'amount']), ['없어진 속성: price']);
  assert.deepEqual(reasons(['cart/module-federation.config.ts', "'./useCart'", "'./cart'"]), ['없어진 expose: useCart']);
  // 쉽게 바꾸지 못하는 오류는 가장 구체적인 TypeScript 문구를 쓴다.
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label: string', 'label: number']), ["Type 'string' is not assignable to type 'number'."]);
});

test('고친 파일과 바뀐 선언의 위치를 알린다', () => {
  const edits = (...changes: Edit[]) => check(...changes).edits.map(({ file, line }) => `${relative(shop, file)}:${line}`);
  // expose가 아닌 내부 파일이고, 구현만 바뀐 formatPrice.ts는 빠진다.
  assert.deepEqual(edits(['cart/src/types.ts', 'price', 'amount'], ['cart/src/formatPrice.ts', '원', ' KRW']), ['cart/src/types.ts:1']);
  const second = edits(['cart/src/Button.tsx', 'export default', '\nexport type Size = 1;\nexport default']);
  assert.deepEqual(second, ['cart/src/Button.tsx:7']);
  assert.deepEqual(edits(['cart/module-federation.config.ts', "'./useCart'", "'./cart'"]).map((place) => place.split(':')[0]), ['cart/module-federation.config.ts']);
  assert.deepEqual(edits(['cart/src/formatPrice.ts', '원', ' KRW']), []);
});

test('계산해 만든 remotes를 host의 import에서 추론하고, remoteAlias가 있으면 그것을 쓴다', () => {
  const edits = new Map<string, string>();
  const replace = (file: string, from: string | RegExp, to: string) => {
    const path = join(shop, file);
    edits.set(path, (edits.get(path) ?? readFileSync(path, 'utf8')).replace(from, to));
  };
  replace('shell/module-federation.config.ts', /remotes: \{.*\}/, 'remotes: Object.fromEntries(names.map((name) => [`@mf/${name}`, url(name)]))');
  replace('shell/src/remotes.ts', 'cart/Button', '@mf/cart/Button');
  replace('cart/src/Button.tsx', /label/g, 'text');
  const places = (alias?: string) =>
    checkRemote(shop, 'cart', new Map(), edits, { remoteAlias: alias }).hosts.filter(({ name }) => name === 'shell')
      .flatMap((host) => host.breakages.map(({ file, line }) => `${relative(shop, file)}:${line}`));
  assert.deepEqual(places(), ['shell/src/Header.tsx:3']);
  assert.deepEqual(places('@mf/{name}'), ['shell/src/Header.tsx:3']);
  assert.deepEqual(places('@other/{name}'), []);
  // expose가 없어져도 추론은 그대로여야 한다.
  replace('cart/module-federation.config.ts', "'./Button'", "'./Btn'");
  assert.deepEqual(places(), ['shell/src/remotes.ts:3']);
});

test('host의 패키지를 찾지 못하면 놓칠 수 있다고 경고한다', () => {
  assert.deepEqual(check().warnings.filter((warning) => warning.includes('찾지 못한')), []);
  const report = check(['shell/src/remotes.ts', "'react'", "'not-installed'"], ['cart/src/Button.tsx', 'label', 'text']);
  assert.ok(report.warnings.some((warning) => warning.startsWith('shell') && warning.includes('not-installed')));
});

test('CLI는 git 기준 시점과 비교한다', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-contract-')));
  t.after(() => rmSync(root, { recursive: true }));
  cpSync(shop, root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');
  const cli = () => spawnSync(process.execPath, [join(project, 'src/cli.ts'), root, 'cart'], { encoding: 'utf8' });

  assert.equal(cli().status, 0);
  const button = join(root, 'cart/src/Button.tsx');
  writeFileSync(button, readFileSync(button, 'utf8').replaceAll('label', 'text'));
  const result = cli();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /shell\/src\/Header\.tsx:3/);
});

test('workspace에 없는 remote는 외부로 표시하고 사용처만 찾는다', () => {
  // cart 폴더가 다른 저장소에 있는 경우. admin은 다른 alias로 같은 remote를 쓴다.
  const current = new Map([[join(shop, 'cart/module-federation.config.ts'), undefined]]);
  const checker = new Checker(shop);
  const apps = checker.apps(current);
  const external = apps.filter((app) => app.isExternal);
  assert.deepEqual(external.map(({ name }) => name), ['cart']);
  const report = checker.check(external[0]!.dir, new Map(), { current, apps, prepare: true });
  const usages = report.hosts.map((host) => `${host.name}: ${[...new Set(host.usages.map(({ expose }) => expose))].sort()}`);
  assert.deepEqual(usages.sort(), ['admin: Button,formatPrice', 'shell: Button,formatPrice,styles,useCart']);
  assert.deepEqual([report.exposes, broken(report)], [[], []]);

  assert.deepEqual(new Checker(shop).apps().filter((app) => app.isExternal), []);
});
