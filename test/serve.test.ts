import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ViewState } from '../src/page.ts';

const project = join(import.meta.dirname, '..');

test('명령을 실행하면 그래프를 보내고, 저장과 커밋을 따라 갱신한다', { timeout: 60_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-serve-')));
  cpSync(join(project, 'fixtures/shop'), root, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('init');
  git('add', '.');
  git('commit', '-m', 'base');

  // 하위 폴더에서 실행해도 저장소 전체를 본다.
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

test('도움말은 시스템 언어로 나오고, 지원하지 않는 언어면 영어로 나온다', () => {
  const help = (locale: string) => execFileSync(process.execPath, [join(project, 'dist/serve.js'), '--help'], { encoding: 'utf8', env: { ...process.env, LC_ALL: locale } });
  assert.match(help('ko_KR.UTF-8'), /^사용법/);
  assert.match(help('en_US.UTF-8'), /^Usage/);
  assert.match(help('fr_FR.UTF-8'), /^Usage/);
});
