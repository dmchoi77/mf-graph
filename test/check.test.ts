import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Checker, checkRemote } from '../src/check.ts';
import { gitBase } from '../src/git.ts';
import { page } from '../src/i18n.ts';

const project = join(import.meta.dirname, '..');
const shop = join(project, 'fixtures/shop');

type Edit = [file: string, from: string, to: string] | [file: string, deleted: undefined];

/** The example on disk is the state before, and the example with edits applied is the state after. */
function check(...edits: Edit[]) {
  const current = new Map<string, string | undefined>();
  for (const [file, from, to] of edits) {
    const path = join(shop, file);
    if (from === undefined) {
      current.set(path, undefined);
      continue;
    }
    const text = current.get(path) ?? readFileSync(path, 'utf8');
    assert.ok(text.includes(from), `'${from}' is not in ${file}`);
    current.set(path, text.replaceAll(from, to));
  }
  return checkRemote(shop, 'cart', new Map(), current);
}
const broken = (report: ReturnType<typeof check>) =>
  report.hosts.flatMap((host) => host.breakages.map(({ file, line }) => `${relative(shop, file)}:${line}`)).sort();

test('reports nothing without changes, even if there are existing errors', () => {
  assert.deepEqual(broken(check()), []);
});

test('tells uses apart from places that could not be checked', () => {
  const usages = check().hosts.flatMap((host) =>
    host.usages.map((u) => `${relative(shop, u.file)}:${u.line} ${u.expose}${u.checked ? '' : ' (unchecked)'}`),
  );
  assert.deepEqual(usages.sort(), [
    'admin/src/Cart.tsx:1 Button',
    'admin/src/price.ts:4 formatPrice',
    'admin/src/price.ts:8 formatPrice (unchecked)',
    'shell/src/Total.tsx:1 formatPrice',
    'shell/src/Total.tsx:2 useCart',
    'shell/src/Total.tsx:3 styles (unchecked)',
    'shell/src/remotes.ts:3 Button',
  ]);
});

test('finds uses through a lazy wrapper when a prop is renamed', () => {
  assert.deepEqual(broken(check(['cart/src/Button.tsx', 'label', 'text'])), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('finds an added required prop', () => {
  const report = check(['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size: number;']);
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('does not report an added optional prop or internal changes', () => {
  const report = check(
    ['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size?: number;'],
    ['cart/src/formatPrice.ts', ' KRW', ' USD'],
  );
  assert.deepEqual(broken(report), []);
});

test('finds a changed internal type imported through a path alias', () => {
  assert.deepEqual(broken(check(['cart/src/types.ts', 'price', 'amount'])), ['shell/src/Total.tsx:7']);
});

test('checks loadRemote with a type argument', () => {
  const report = check(['cart/src/formatPrice.ts', 'price: number', 'price: number, currency: string']);
  assert.deepEqual(broken(report), ['admin/src/price.ts:5', 'shell/src/Total.tsx:7']);
});

test('finds untyped loadRemote calls too when an expose is renamed', () => {
  const report = check(['cart/module-federation.config.ts', './formatPrice\'', './price\'']);
  assert.deepEqual(broken(report), ['admin/src/price.ts:4', 'admin/src/price.ts:8', 'shell/src/Total.tsx:1']);
});

test('finds a deleted exposed file', () => {
  assert.deepEqual(broken(check(['cart/src/Button.tsx', undefined])), ['admin/src/Cart.tsx:1', 'shell/src/remotes.ts:3']);
});

test('does not report host code that was fixed along with the remote', () => {
  const report = check(['cart/src/Button.tsx', 'label', 'text'], ['shell/src/Header.tsx', 'label', 'text']);
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3']);
});

test('reports a new issue in a place that already had another error', () => {
  const button = join(shop, 'cart/src/Button.tsx');
  // The hosts pass a string, so their label already has an error at the base.
  const base = readFileSync(button, 'utf8').replace('label: string;', 'label: number;');
  const places = (current: string) => broken(checkRemote(shop, 'cart', new Map([[button, base]]), new Map([[button, current]])));
  assert.deepEqual(places(base.replaceAll('label', 'text')), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
  assert.deepEqual(places(base.replace('label: number;', 'label: number;\n  size?: number;')), []);
  assert.deepEqual(places(base.replace('label: number;', 'label: number | boolean;')), []);
});

test('compares with a base that has other compiler options', () => {
  const [config, button] = [join(shop, 'cart/tsconfig.json'), join(shop, 'cart/src/Button.tsx')];
  const before = readFileSync(config, 'utf8');
  const after = before.replace('"compilerOptions": {', '"compilerOptions": { "importHelpers": true,');
  assert.notEqual(after, before);
  const places = (edits: [string, string][]) => broken(checkRemote(shop, 'cart', new Map([[config, before]]), new Map([[config, after], ...edits])));
  assert.deepEqual(places([]), []);
  assert.deepEqual(places([[button, readFileSync(button, 'utf8').replaceAll('label', 'text')]]), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('reads the external form of remotes', () => {
  const report = check(
    ['admin/module-federation.config.ts', "name: 'cart', entry: '", "external: 'cart@"],
    ['cart/src/Button.tsx', 'label', 'text'],
  );
  assert.deepEqual(broken(report), ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
});

test('only warns when exposes cannot be read statically, without treating them as removed', () => {
  const report = check(['cart/module-federation.config.ts', "'./Button': './src/Button'", '...getExposes()']);
  assert.deepEqual(broken(report), []);
  assert.ok(report.warnings.some((warning) => warning.includes('getExposes')));
});

test('does not let @ts-ignore on a remote import hide a mismatch', () => {
  const typed = ['shell/src/remotes.ts', "lazy(() => import('cart/Button'))", `lazy<(props: { label: string }) => any>(() =>
  // @ts-ignore for when the type file is missing
  import('cart/Button'))`] satisfies Edit;
  assert.deepEqual(broken(check(typed)), []);
  assert.deepEqual(broken(check(typed, ['cart/src/Button.tsx', 'label', 'text'])), ['admin/src/Cart.tsx:3', 'shell/src/remotes.ts:5']);
});

test('summarizes the cause in one line', () => {
  const reasons = (...edits: Edit[]) => [...new Set(check(...edits).hosts.flatMap((host) => host.breakages.map(({ cause }) => page.en.cause(cause))))];
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label', 'text']), ['Removed property: label']);
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label: string;', 'label: string;\n  size: number;']), ['Missing required property: size']);
  assert.deepEqual(reasons(['cart/src/types.ts', 'price', 'amount']), ['Removed property: price']);
  assert.deepEqual(reasons(['cart/module-federation.config.ts', "'./useCart'", "'./cart'"]), ['Removed expose: useCart']);
  // Errors that are hard to simplify use the most specific TypeScript message.
  assert.deepEqual(reasons(['cart/src/Button.tsx', 'label: string', 'label: number']), ["Type 'string' is not assignable to type 'number'."]);
});

test('infers computed remotes from the imports in the host, and uses remoteAlias if given', () => {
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
  // Inference must not change when an expose is gone.
  replace('cart/module-federation.config.ts', "'./Button'", "'./Btn'");
  assert.deepEqual(places(), ['shell/src/remotes.ts:3']);
  replace('cart/module-federation.config.ts', /exposes: \{[^}]*\}[^}]*\}/, 'exposes: {}');
  assert.ok(places().includes('shell/src/remotes.ts:3'));
});

test('warns that issues may be missed when a package of the host cannot be found', () => {
  assert.deepEqual(check().warnings.filter((warning) => warning.includes('could not be found')), []);
  const report = check(['shell/src/remotes.ts', "'react'", "'not-installed'"], ['cart/src/Button.tsx', 'label', 'text']);
  assert.ok(report.warnings.some((warning) => warning.startsWith('shell') && warning.includes('not-installed')));
});

test('the CLI compares with the git base', (t) => {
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

test('reports the uses of a remote that was renamed, deleted or left without exposes', () => {
  const config = join(shop, 'cart/module-federation.config.ts');
  const text = readFileSync(config, 'utf8');
  const brokenBy = (after: string | undefined, before = text, name = 'cart') => {
    const host = join(shop, 'shell/module-federation.config.ts');
    const current = new Map([[config, after], [host, readFileSync(host, 'utf8').replace('cart@', `${name}@`)]]);
    const checker = new Checker(shop);
    const base = new Map([[config, before]]);
    const apps = checker.apps(current, false, base);
    const remote = apps.find((app) => app.name === name)!;
    return broken(checker.check(remote.dir, base, { current, apps, skipUnchanged: true }));
  };
  const uses = ['admin/src/Cart.tsx:1', 'admin/src/price.ts:4', 'admin/src/price.ts:8', 'shell/src/Total.tsx:1', 'shell/src/Total.tsx:2', 'shell/src/Total.tsx:3', 'shell/src/remotes.ts:3'];
  assert.deepEqual(brokenBy(text.replace("name: 'cart'", "name: 'basket'")), uses);
  assert.deepEqual(brokenBy(undefined), uses);
  assert.deepEqual(brokenBy(text.replace(/exposes: \{[\s\S]*?\n  \},/, 'exposes: {},')), uses);
  // A config that can no longer be read does not mean that the remote is gone.
  assert.deepEqual(brokenBy(text.replace("name: 'cart'", 'name: getName()'), text.replace("name: 'cart'", "name: 'store'"), 'store'), []);
  assert.deepEqual(brokenBy(text.replace(/exposes: \{[\s\S]*?\n  \},/, 'exposes: getExposes(),')), []);
  assert.deepEqual(brokenBy("import { config } from 'shared-config';\nexport default config({ name: 'cart', ...config });"), []);
  // It was already gone at the base.
  const renamed = text.replace("name: 'cart'", "name: 'basket'");
  assert.deepEqual(brokenBy(renamed, renamed), []);
});

/** The example in a git repository. files are added to it before the commit. */
function committed(t: TestContext, files: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-moved-')));
  t.after(() => rmSync(root, { recursive: true }));
  cpSync(shop, root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('.gitignore', 'node_modules\n');
  for (const [file, text] of Object.entries(files)) write(file, text);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');
  return {
    write,
    move(from: string, to: string) {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      renameSync(join(root, from), join(root, to));
    },
    replace: (file: string, from: string, to: string) => write(file, readFileSync(join(root, file), 'utf8').replaceAll(from, to)),
    check(remote: string) {
      const report = checkRemote(root, remote.includes('/') ? join(root, remote) : remote, gitBase(root, 'HEAD'));
      return {
        broken: report.hosts.flatMap((host) => host.breakages.map(({ file, line }) => `${relative(root, file)}:${line}`)).sort(),
        changed: report.exposes.filter(({ changed }) => changed).map(({ key }) => key),
        causedBy: report.causedBy?.map((dir) => relative(root, dir)),
      };
    },
  };
}
const unchanged = { broken: [], changed: [], causedBy: undefined };

test('compares a remote that was moved with its old folder', (t) => {
  // The types depend on a tsconfig and a source outside the remote, and the relative paths to them change with the move.
  const { move, replace, check } = committed(t, {
    'tsconfig.base.json': '{ "compilerOptions": { "strict": true } }',
    'cart/tsconfig.json': readFileSync(join(shop, 'cart/tsconfig.json'), 'utf8').replace('"strict": true,', '').replace('{', '{ "extends": "../tsconfig.base.json",'),
    'shared/price.ts': 'export interface Price { amount: number }',
    'cart/src/formatPrice.ts': `import type { Price } from '../../shared/price';\nexport const formatPrice = (price: number | Price) => (price ? \`\${price} KRW\` : undefined);`,
  });
  move('cart', 'apps/cart');
  replace('apps/cart/tsconfig.json', '../tsconfig.base.json', '../../tsconfig.base.json');
  replace('apps/cart/src/formatPrice.ts', '../../shared', '../../../shared');
  assert.deepEqual(check('cart'), unchanged);
  replace('apps/cart/src/Button.tsx', 'label', 'text');
  assert.deepEqual(check('cart'), { ...unchanged, broken: ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3'], changed: ['Button'] });
  replace('apps/cart/module-federation.config.ts', "'./useCart': './src/useCart.ts',", '');
  assert.deepEqual(check('cart').broken, ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3', 'shell/src/Total.tsx:2']);
});

test('does not match a remote with another folder when several share its name or the old folder is still a remote', (t) => {
  const config = readFileSync(join(shop, 'cart/module-federation.config.ts'), 'utf8');
  const button = readFileSync(join(shop, 'cart/src/Button.tsx'), 'utf8');
  const copy = { 'other/cart/package.json': '{}', 'other/cart/module-federation.config.ts': config, 'other/cart/src/Button.tsx': button };
  const shared = committed(t, copy);
  shared.move('cart', 'apps/cart');
  shared.replace('apps/cart/src/Button.tsx', 'label', 'text');
  assert.deepEqual(shared.check('apps/cart'), unchanged);
  // The one that stayed is still compared with its own folder.
  shared.replace('other/cart/src/Button.tsx', 'label', 'title');
  assert.deepEqual(shared.check('other/cart').changed, ['Button']);
  // Only one is left, but it may be either of the two.
  shared.move('other/cart', 'other/gone');
  shared.replace('other/gone/module-federation.config.ts', "'cart'", "'gone'");
  assert.deepEqual(shared.check('apps/cart'), unchanged);

  const renamed = committed(t);
  renamed.replace('cart/module-federation.config.ts', "'cart'", "'basket'");
  for (const [file, text] of Object.entries(copy)) renamed.write(file, text.replaceAll('label', 'text'));
  assert.deepEqual(renamed.check('other/cart'), unchanged);
});

test('compares another remote that a remote uses with its old folder when it was moved', (t) => {
  const { move, replace, check } = committed(t, {
    'ui/package.json': '{}',
    'ui/vite.config.ts': `export default { plugins: [federation({ name: 'ui', exposes: { './Button': './src/Button.tsx' } })] };`,
    'ui/src/Button.tsx': readFileSync(join(shop, 'cart/src/Button.tsx'), 'utf8'),
    'cart/module-federation.config.ts': `export default { name: 'cart', exposes: { './Button': './src/Button.tsx' }, remotes: { ui: 'ui@x' } };`,
    'cart/src/Button.tsx': `export { default } from 'ui/Button';`,
  });
  move('ui', 'apps/ui');
  assert.deepEqual(check('cart'), unchanged);
  replace('apps/ui/src/Button.tsx', 'label', 'text');
  assert.deepEqual(check('cart'), { broken: ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3'], changed: ['Button'], causedBy: ['apps/ui'] });
});

test('marks a remote outside the workspace as external and only finds its uses', () => {
  // As if the cart folder were in another repository. admin uses the same remote by another alias.
  const current = new Map([[join(shop, 'cart/module-federation.config.ts'), undefined]]);
  const checker = new Checker(shop);
  const apps = checker.apps(current);
  const external = apps.filter((app) => app.isExternal);
  assert.deepEqual(external.map(({ name }) => name), ['cart']);
  const report = checker.check(external[0]!.dir, current, { current, apps });
  const usages = report.hosts.map((host) => `${host.name}: ${[...new Set(host.usages.map(({ expose }) => expose))].sort()}`);
  assert.deepEqual(usages.sort(), ['admin: Button,formatPrice', 'shell: Button,formatPrice,styles,useCart']);
  assert.deepEqual([report.exposes, broken(report)], [[], []]);

  assert.deepEqual(new Checker(shop).apps().filter((app) => app.isExternal), []);
});
