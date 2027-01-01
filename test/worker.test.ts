import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Report } from '../src/check.ts';
import type { Problem, Request, Response } from '../src/worker.ts';

const project = join(import.meta.dirname, '..');

/** Starts the worker in a workspace where cart uses packages/ui outside the app. */
function start(t: TestContext, { git }: { git: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-worker-')));
  cpSync(join(project, 'fixtures/shop'), root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  mkdirSync(join(root, 'packages/ui'), { recursive: true });
  const shared = join(root, 'packages/ui/props.ts');
  writeFileSync(shared, 'export interface ButtonProps { label: string; onClick?: () => void }\n');
  const button = join(root, 'cart/src/Button.tsx');
  writeFileSync(button, `import type { ButtonProps } from '../../packages/ui/props';\nexport default (props: ButtonProps) => <button {...props} />;\n`);
  if (git) {
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    const run = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
    run('init');
    run('add', '.');
    run('commit', '-m', 'base');
  }

  const worker = fork(join(project, 'src/worker.ts'), [root, 'HEAD']);
  t.after(() => {
    worker.kill();
    rmSync(root, { recursive: true });
  });
  /** Sends a request and collects the results until the check ends. */
  const request = (message: Request) =>
    new Promise<{ reports: Report[]; problems: Problem[] }>((resolve) => {
      const reports: Report[] = [];
      const receive = (response: Response) => {
        if (response.type === 'report') reports.push(response.report);
        if (response.type !== 'state' || response.busy) return;
        worker.off('message', receive);
        resolve({ reports, problems: response.problems });
      };
      worker.on('message', receive);
      worker.send(message);
    });
  return { root, shared, request };
}
const breakages = (reports: Report[]) => reports.flatMap((report) => report.hosts).flatMap((host) => host.breakages).length;

test('checks the remotes that use a shared file outside the app when it is edited', async (t) => {
  const { root, shared, request } = start(t, { git: true });
  const first = await request({});
  assert.deepEqual([first.reports.length, breakages(first.reports)], [1, 0]);

  writeFileSync(shared, readFileSync(shared, 'utf8').replace('label', 'text'));
  assert.equal(breakages((await request({ files: [shared] })).reports), 2);

  const unrelated = join(root, 'packages/unrelated.ts');
  writeFileSync(unrelated, 'export {};');
  assert.equal((await request({ files: [unrelated] })).reports.length, 0);
});

test('reports the reason outside a git repository and still shows uses', async (t) => {
  const { request } = start(t, { git: false });
  const { reports, problems } = await request({});
  assert.equal(reports[0]!.hosts.flatMap((host) => host.usages).length, 7);
  assert.deepEqual(problems.map(({ kind }) => kind), ['git']);
});

test('with uncommitted changes, sends uses first and breakages later', async (t) => {
  const { shared, request } = start(t, { git: true });
  writeFileSync(shared, readFileSync(shared, 'utf8').replace('label', 'text'));
  const { reports } = await request({});
  assert.deepEqual(reports.map((report) => [report.hosts.flatMap((host) => host.usages).length, breakages([report])]), [[7, 0], [7, 2]]);
});

test('checks a remote again when another remote it uses is edited', async (t) => {
  const { root, request } = start(t, { git: true });
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('ui/vite.config.ts', `export default { plugins: [federation({ name: 'ui', exposes: { './size': './size.ts' } })] };`);
  write('ui/package.json', '{}');
  write('ui/size.ts', 'export const size = 1;');
  write('mid/vite.config.ts', `export default { plugins: [federation({ name: 'mid', exposes: { './size': './size.ts' }, remotes: { ui: 'ui@x' } })] };`);
  write('mid/package.json', '{}');
  write('mid/size.ts', `export * from 'ui/size';`);
  write('top/vite.config.ts', `export default { plugins: [federation({ name: 'top', remotes: { mid: 'mid@x' } })] };`);
  write('top/package.json', '{}');
  write('top/use.ts', `import { size } from 'mid/size';\nsize.toFixed();`);
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'nested'], { cwd: root });
  assert.equal(breakages((await request({})).reports), 0);
  write('ui/size.ts', `export const size = 'a';`);
  const { reports } = await request({ files: [join(root, 'ui/size.ts')] });
  assert.deepEqual(reports.flatMap(({ remote, hosts }) => hosts.flatMap((host) => host.breakages.map(({ line }) => [remote, host.name, line]))), [['mid', 'top', 2]]);
});

test('keeps checking a remote after its last expose is removed', async (t) => {
  const { root, request } = start(t, { git: true });
  await request({});
  const config = join(root, 'cart/module-federation.config.ts');
  const text = readFileSync(config, 'utf8');
  const result = async (next: string) => {
    writeFileSync(config, next);
    const { reports } = await request({ files: [config] });
    return [reports.map(({ dir }) => dir), breakages(reports)];
  };
  const cart = join(root, 'cart');
  assert.deepEqual(await result(text.replace(/exposes: \{[^}]*\}[^}]*\}/, 'exposes: {}')), [[cart], 7]);
  assert.deepEqual(await result(text.replace(/exposes: \{[^}]*\}[^}]*\},/, '')), [[cart], 7]);
  // Options that moved somewhere unreadable are not removed exposes.
  assert.equal((await result("import { config } from 'shared-config';\nexport default config({ name: 'cart', ...config });"))[1], 0);
  assert.deepEqual(await result(text), [[cart], 0]);
});

test('reports a remote renamed in a file its config imports, and clears it when reverted', async (t) => {
  const { root, request } = start(t, { git: true });
  const config = join(root, 'cart/module-federation.config.ts');
  const options = join(root, 'cart/options.ts');
  const text = readFileSync(config, 'utf8');
  writeFileSync(options, text);
  writeFileSync(config, `export { default } from './options';`);
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'options'], { cwd: root });
  assert.equal(breakages((await request({})).reports), 0);
  for (let round = 0; round < 2; round++) {
    writeFileSync(options, text.replace("name: 'cart'", "name: 'basket'"));
    assert.equal(breakages((await request({ files: [options] })).reports), 7);
    writeFileSync(options, text);
    assert.equal(breakages((await request({ files: [options] })).reports), 0);
  }
});
