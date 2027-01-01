#!/usr/bin/env node
import { execFileSync, fork, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, watch } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { CheckerSettings, Report } from './check.ts';
import { buildGraph } from './graph.ts';
import { watchSources } from './watch.ts';
import type { ViewState } from './webview.ts';
import type { AppIndex, Request, Response } from './worker.ts';

const HELP = `사용법: mf-graph [폴더] [옵션]

Module Federation의 host와 remote 연결, 지금 변경으로 깨지는 곳을 브라우저에 보여준다.
폴더를 생략하면 현재 git 저장소 전체를 본다.

  --base <ref>         비교 기준 git ref (기본값 HEAD)
  --editor <이름>      경로를 눌렀을 때 열 에디터: vscode, cursor, windsurf, zed 등
  --port <번호>        포트 (기본값 4400, 쓰고 있으면 다른 포트)
  --no-open            브라우저를 열지 않음
  --alias <형식>       host가 remote를 import하는 형식을 직접 지정. 예: '@remote/{name}'
  --condition <이름>   내부 패키지의 소스를 가리키는 exports 조건을 직접 지정`;

const { positionals, values } = readArgs();
if (values.help) {
  console.log(HELP);
  process.exit();
}
const folder = positionals[0] ?? git('rev-parse', '--show-toplevel') ?? '.';
if (!existsSync(folder)) fail(`폴더를 찾지 못했습니다: ${folder}`);
const root = realpathSync(folder);
const base = values.base;
const editor = values.editor ?? (process.env.CURSOR_TRACE_ID ? 'cursor' : 'vscode');
if (!/^[a-z][a-z0-9+.-]*$/.test(editor)) fail(`에디터 이름이 올바르지 않습니다: ${editor}`);

let apps: AppIndex[] = [];
const reports = new Map<string, Report>();
let busy = true;
let problems: string[] = [];
const clients = new Set<ServerResponse>();

const settings: CheckerSettings = { remoteAlias: values.alias, customConditions: values.condition };
// 큰 remote는 혼자 4GB를 쓴다.
const memory = Math.min(8192, Math.floor((totalmem() / 2 ** 20) * 0.6));
const worker = fork(join(import.meta.dirname, 'worker.cjs'), [root, base, JSON.stringify(settings)], { execArgv: [`--max-old-space-size=${memory}`] });
worker.on('message', (message: Response) => {
  if (message.type === 'apps') {
    apps = message.apps;
    for (const dir of reports.keys()) if (!message.remotes.includes(dir)) reports.delete(dir);
  } else if (message.type === 'report') {
    reports.set(message.report.dir, message.report);
  } else {
    ({ busy, problems } = message);
  }
  for (const client of clients) send(client);
});
worker.on('exit', (code) => fail(`검사 프로세스가 종료되었습니다(${code}).`));
const request = (message: Request) => worker.send(message);
request({ type: 'change' });
watchSources(root, (files, structural) => request({ type: 'change', files, structural }));
// 커밋하거나 브랜치를 바꾸면 비교 기준이 달라진다.
const headLog = git('-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD');
if (headLog && existsSync(headLog)) watch(dirname(headLog), (_, name) => name === 'HEAD' && request({ type: 'change' }));

function send(client: ServerResponse) {
  const state: ViewState = { graph: buildGraph(apps, reports), base, busy, problems, editor };
  client.write(`data: ${JSON.stringify(state)}\n\n`);
}

const PAGE = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>Module Federation</title>
  <link rel="stylesheet" href="/browser.css">
</head>
<body>
  <div id="summary" role="status"></div>
  <div id="scroll"><div id="graph"></div></div>
  <section id="detail"></section>
  <script src="/webview.js"></script>
</body>
</html>`;
const asset = (name: string) => readFileSync(join(import.meta.dirname, name));
const pages: Record<string, [type: string, body: string | Buffer]> = {
  '/': ['text/html; charset=utf-8', PAGE],
  '/webview.js': ['text/javascript; charset=utf-8', asset('webview.js')],
  '/browser.css': ['text/css; charset=utf-8', asset('browser.css')],
};

const server = createServer((incoming, response) => {
  // 다른 사이트가 도메인을 이 주소로 바꿔 소스 경로를 읽어 가지 못하게 한다.
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(incoming.headers.host ?? '')) return response.writeHead(403).end();
  if (incoming.url === '/events') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    clients.add(response);
    response.on('close', () => clients.delete(response));
    return send(response);
  }
  const page = pages[incoming.url ?? ''];
  if (!page) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': page[0], 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'" }).end(page[1]);
});
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE' || values.port) fail(error.message);
  server.listen(0, '127.0.0.1');
});
server.on('listening', () => {
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  console.log(`${url}\n${root} (비교 기준 ${base})\n끝내려면 Ctrl+C`);
  if (!values['no-open']) openBrowser(url);
});
server.listen(Number(values.port ?? 4400), '127.0.0.1');

function openBrowser(url: string) {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
  spawn(command!, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function git(...args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        base: { type: 'string', default: 'HEAD' },
        editor: { type: 'string' },
        port: { type: 'string' },
        'no-open': { type: 'boolean' },
        alias: { type: 'string' },
        condition: { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${HELP}`);
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
