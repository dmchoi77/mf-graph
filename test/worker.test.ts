import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Report } from '../src/check.ts';
import type { Problem, Request, Response } from '../src/worker.ts';

const project = join(import.meta.dirname, '..');

/** cart가 앱 밖의 packages/ui를 쓰는 workspace에서 worker를 띄운다. */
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
  /** 요청을 보내고 검사가 끝날 때까지의 결과를 모은다. */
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

test('앱 밖의 공용 파일을 고쳐도 그 파일을 쓰는 remote를 검사한다', async (t) => {
  const { root, shared, request } = start(t, { git: true });
  const first = await request({});
  assert.deepEqual([first.reports.length, breakages(first.reports)], [1, 0]);

  writeFileSync(shared, readFileSync(shared, 'utf8').replace('label', 'text'));
  assert.equal(breakages((await request({ files: [shared] })).reports), 2);

  const unrelated = join(root, 'packages/unrelated.ts');
  writeFileSync(unrelated, 'export {};');
  assert.equal((await request({ files: [unrelated] })).reports.length, 0);
});

test('git 저장소가 아니면 이유를 알리고 사용처는 보여준다', async (t) => {
  const { request } = start(t, { git: false });
  const { reports, problems } = await request({});
  assert.equal(reports[0]!.hosts.flatMap((host) => host.usages).length, 7);
  assert.deepEqual(problems.map(({ kind }) => kind), ['git']);
});

test('커밋하지 않은 변경이 있으면 사용처를 먼저 보내고 깨진 곳은 뒤에 보낸다', async (t) => {
  const { shared, request } = start(t, { git: true });
  writeFileSync(shared, readFileSync(shared, 'utf8').replace('label', 'text'));
  const { reports } = await request({});
  assert.deepEqual(reports.map((report) => [report.hosts.flatMap((host) => host.usages).length, breakages([report])]), [[7, 0], [7, 2]]);
});

test('remote가 쓰는 다른 remote를 고치면 그 remote도 다시 검사한다', async (t) => {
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
