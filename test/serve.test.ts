import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ViewState } from '../src/page.ts';

const project = join(import.meta.dirname, '..');

test('sends the graph when the command is run, and updates it on saves and commits', { timeout: 60_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-serve-')));
  cpSync(join(project, 'fixtures/shop'), root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');

  // Covers the whole repository even when run in a subfolder.
  const command = spawn(process.execPath, [join(project, 'dist/serve.js'), '--no-open', '--editor', 'cursor'], { cwd: join(root, 'cart') });
  t.after(() => {
    command.kill();
    rmSync(root, { recursive: true });
  });
  const url = await new Promise<string>((resolve, reject) => {
    command.stdout.on('data', (data) => /http:\S+/.test(String(data)) && resolve(/http:\S+/.exec(String(data))![0]));
    command.stderr.on('data', (data) => reject(new Error(String(data))));
  });
  assert.match(await (await fetch(url)).text(), /page\.js/);
  const statusFor = (host: string) => new Promise((resolve) => get(url, { headers: { host } }, (response) => resolve(response.resume().statusCode)));
  assert.equal(await statusFor('evil.example'), 403);

  const stream = (await fetch(`${url}/events`)).body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const until = async (expected: (state: ViewState) => boolean) => {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        buffer += (await stream.read()).value;
        continue;
      }
      const state = JSON.parse(buffer.slice('data: '.length, end)) as ViewState;
      buffer = buffer.slice(end + 2);
      if (!state.busy && expected(state)) return state;
    }
  };
  const broken = (state: ViewState) => state.graph.edges.reduce((count, edge) => count + edge.breakages.length, 0);

  const first = await until((state) => state.graph.edges.every((edge) => edge.usages));
  assert.deepEqual([first.graph.nodes.map(({ name }) => name).sort(), broken(first), first.editor], [['admin', 'cart', 'shell'], 0, 'cursor']);
  const button = join(root, 'cart/src/Button.tsx');
  writeFileSync(button, readFileSync(button, 'utf8').replaceAll('label', 'text'));
  await until((state) => broken(state) === 2);
  git('commit', '-am', 'change');
  await until((state) => broken(state) === 0);
});

test('shows help in the system language, or in English if the language is not supported', () => {
  const help = (locale: string) => execFileSync(process.execPath, [join(project, 'dist/serve.js'), '--help'], { encoding: 'utf8', env: { ...process.env, LC_ALL: locale } });
  assert.match(help('ko_KR.UTF-8'), /^\p{Script=Hangul}/u);
  assert.match(help('en_US.UTF-8'), /^Usage/);
  assert.match(help('fr_FR.UTF-8'), /^Usage/);
});

test('--check prints the result and ends with an exit code', { timeout: 60_000 }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-check-')));
  t.after(() => rmSync(root, { recursive: true }));
  cpSync(join(project, 'fixtures/shop'), root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');
  const check = (...args: string[]) => spawnSync(process.execPath, [join(project, 'dist/serve.js'), root, '--check', ...args], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });

  const clean = check();
  assert.deepEqual([clean.status, clean.stderr], [0, '']);
  assert.match(clean.stdout, /No compatibility issues \(compared with HEAD\)/);

  const config = join(root, 'cart/module-federation.config.ts');
  writeFileSync(config, readFileSync(config, 'utf8').replace("name: 'cart'", "name: 'basket'"));
  const renamed = check();
  assert.equal(renamed.status, 1, renamed.stderr);
  assert.match(renamed.stdout, /shell → cart: 4 issues\n(.*\n)*  shell\/src\/remotes\.ts:3:\d+  Removed expose: Button/);

  // A moved remote is compared with its old folder.
  git('checkout', '.');
  mkdirSync(join(root, 'apps'));
  renameSync(join(root, 'cart'), join(root, 'apps/cart'));
  assert.equal(check().status, 0);
  const button = join(root, 'apps/cart/src/Button.tsx');
  writeFileSync(button, readFileSync(button, 'utf8').replaceAll('label', 'text'));
  const moved = check();
  assert.equal(moved.status, 1, moved.stderr);
  assert.match(moved.stdout, /admin\/src\/Cart\.tsx:3:\d+  Removed property: label\n(.*\n)*  shell\/src\/Header\.tsx:3:\d+  Removed property: label/);

  // Must not pass when the base cannot be read, as in a shallow clone.
  const noBase = check('--base', 'origin/none');
  assert.equal(noBase.status, 1);
  assert.match(noBase.stderr, /origin\/none/);

  // Nothing to check also means that the folder is wrong.
  assert.equal(spawnSync(process.execPath, [join(project, 'dist/serve.js'), join(root, 'apps/cart/src'), '--check']).status, 1);
});

test('--check does not say that there are no issues when packages are missing', { timeout: 60_000 }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-missing-')));
  t.after(() => rmSync(root, { recursive: true }));
  cpSync(join(project, 'fixtures/shop'), root, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');
  const button = join(root, 'cart/src/Button.tsx');
  writeFileSync(button, readFileSync(button, 'utf8').replace('label: string;', 'label: string;\n  size?: number;'));

  const result = spawnSync(process.execPath, [join(project, 'dist/serve.js'), root, '--check'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /could not be found may be missed: react/);
  assert.match(result.stdout, /Some parts could not be checked \(compared with HEAD\)/);
  assert.doesNotMatch(result.stdout, /No compatibility issues/);
});

test('--check lists the uses it cannot read and does not say that there are no issues', { timeout: 60_000 }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-runtime-')));
  t.after(() => rmSync(root, { recursive: true }));
  const files = {
    'cart/vite.config.ts': `export default { plugins: [federation({ name: 'cart', exposes: { './Button': './src/Button.ts' } })] };`,
    'cart/src/Button.ts': 'export default (label: string) => label;',
    // Found before the config with the exposes
    'cart/rspack.config.ts': `export default { plugins: [new ModuleFederationPlugin({ name: 'cart_dev' })] };`,
    'shell/vite.config.ts': `export default { plugins: [federation({ name: 'shell', remotes: {} })] };`,
    // Registers its remotes at runtime
    'admin/vite.config.ts': `export default { plugins: [federation({ name: 'admin' })] };`,
    'admin/src/load.ts': `import { loadRemote } from '@module-federation/enhanced/runtime';\nexport const load = (name: string) => loadRemote(\`\${name}/Button\`);`,
    // Not Module Federation
    'admin/src/search.ts': 'const loadRemote = (term: string) => fetch(term);\nexport const search = (term: string) => loadRemote(term);',
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');

  const check = () => spawnSync(process.execPath, [join(project, 'dist/serve.js'), root, '--check'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
  const place = '! admin/src/load.ts:2:39  Not checked because loadRemote is not given a string literal';
  const none = check();
  assert.equal(none.status, 0, none.stderr);
  assert.deepEqual(none.stdout.trim().split('\n'), [place, 'No uses of the remotes were found (compared with HEAD)']);

  // Another use that can be read does not make up for the one that cannot.
  writeFileSync(join(root, 'shell/button.ts'), `import { loadRemote } from '@module-federation/enhanced/runtime';\nexport const button = loadRemote('cart/Button');`);
  const some = check();
  assert.equal(some.status, 0, some.stderr);
  assert.deepEqual(some.stdout.trim().split('\n').slice(-2), [place, 'Some parts could not be checked (compared with HEAD)']);

  rmSync(join(root, 'cart/src/Button.ts'));
  const broken = check();
  assert.equal(broken.status, 1, broken.stderr);
  assert.deepEqual(broken.stdout.trim().split('\n'), ['shell → cart: 1 issue', '  shell/button.ts:2:34  Removed expose: Button', place]);
});
