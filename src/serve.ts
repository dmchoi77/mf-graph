#!/usr/bin/env node
import { execFileSync, fork, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, watch } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { totalmem } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import type { CheckerSettings, Report } from './check.ts';
import { buildGraph, verdict } from './graph.ts';
import { cli, page as messages, pickLanguage } from './i18n.ts';
import { watchSources } from './watch.ts';
import type { ViewState } from './page.ts';
import type { AppIndex, Problem, Request, Response } from './worker.ts';

const language = pickLanguage([Intl.DateTimeFormat().resolvedOptions().locale]);
const text = cli[language];
const { positionals, values } = readArgs();
if (values.help) {
  console.log(text.help);
  process.exit();
}
const folder = positionals[0] ?? git('rev-parse', '--show-toplevel') ?? '.';
if (!existsSync(folder)) fail(text.noFolder(folder));
const root = realpathSync(folder);
const base = values.base;
const editor = values.editor ?? (process.env.CURSOR_TRACE_ID ? 'cursor' : 'vscode');
if (!/^[a-z][a-z0-9+.-]*$/.test(editor)) fail(text.badEditor(editor));

let apps: AppIndex[] = [];
const reports = new Map<string, Report>();
let busy = true;
let problems: Problem[] = [];
const clients = new Set<ServerResponse>();

const settings: CheckerSettings = { remoteAlias: values.alias, customConditions: values.condition };
// A large remote takes 4 GB on its own.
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
    if (values.check && !busy) return printResult();
  }
  for (const client of clients) send(client);
});
worker.on('exit', (code) => fail(text.workerExited(code)));
const request = (message: Request) => worker.send(message);
request({});
if (!values.check) {
  watchSources(root, (files, structural) => request({ files, structural }));
  // Committing or switching branches changes what the base is.
  const headLog = git('-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD');
  if (headLog && existsSync(headLog)) watch(dirname(headLog), (_, name) => name === 'HEAD' && request({}));
}

/** For --check: prints the result and ends. Anything that kept the check from running counts as a failure. */
function printResult() {
  worker.removeAllListeners();
  worker.kill();
  const words = messages[language];
  const graph = buildGraph(apps, reports);
  const { nodes, edges } = graph;
  if (!nodes.length) fail(words.noConfig);
  const names = new Map(nodes.map(({ id, name }) => [id, name]));
  const broken = edges.filter(({ breakages }) => breakages.length);
  for (const { from, to, breakages } of broken) {
    console.log(`${names.get(from)} → ${names.get(to)}: ${words.brokenPlaces(breakages.length)}`);
    for (const { file, line, column, cause } of breakages) console.log(`  ${relative(root, file)}:${line}:${column}  ${words.cause(cause)}`);
  }
  for (const warning of new Set([...reports.values()].flatMap(({ warnings }) => warnings))) console.log(`! ${warning}`);
  for (const place of new Set(nodes.flatMap(({ computedLoads }) => computedLoads.map(({ file, line, column }) => `${relative(root, file)}:${line}:${column}`)))) console.log(`! ${place}  ${words.computedLoad}`);
  for (const problem of problems) console.error(words.problem(problem));
  if (!broken.length && !problems.length) console.log(`${words[verdict(graph)]} (${words.comparedWith(base)})`);
  process.exitCode = broken.length || problems.length ? 1 : 0;
}

function send(client: ServerResponse) {
  const state: ViewState = { graph: buildGraph(apps, reports), base, busy, problems, editor };
  client.write(`data: ${JSON.stringify(state)}\n\n`);
}

const PAGE = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>mf-graph</title>
  <link rel="stylesheet" href="/page.css">
</head>
<body>
  <header><h1>mf-graph</h1><div id="summary" role="status"></div><div id="settings"></div></header>
  <div id="tools" hidden></div>
  <div id="scroll"><div id="graph"></div></div>
  <section id="detail"></section>
  <script src="/page.js"></script>
</body>
</html>`;
const asset = (name: string) => readFileSync(join(import.meta.dirname, name));
const pages: Record<string, [type: string, body: string | Buffer]> = {
  '/': ['text/html; charset=utf-8', PAGE],
  '/page.js': ['text/javascript; charset=utf-8', asset('page.js')],
  '/page.css': ['text/css; charset=utf-8', asset('page.css')],
};

const server = createServer((incoming, response) => {
  // Keep other sites from pointing their domain at this address to read source paths.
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
  console.log(text.started(url, root, base));
  if (!values['no-open']) openBrowser(url);
});
if (!values.check) server.listen(Number(values.port ?? 4400), '127.0.0.1');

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
        check: { type: 'boolean' },
        editor: { type: 'string' },
        port: { type: 'string' },
        'no-open': { type: 'boolean' },
        alias: { type: 'string' },
        condition: { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${text.help}`);
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
