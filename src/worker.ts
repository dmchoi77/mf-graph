import ts from 'typescript';
import { Checker, hostsOf, nestedRemotes, type CheckerSettings, type Report } from './check.ts';
import { isConfigFile, stackOf, type FederationApp } from './federation.ts';
import { gitBase } from './git.ts';
import type { Overlay } from './files.ts';

/** files가 없으면 전체를 다시 검사한다. 파일이 생기거나 없어졌으면 structural을 켠다. */
export type Request = { files?: string[]; structural?: boolean };
export interface AppIndex {
  dir: string;
  name: string;
  /** UI 라이브러리와 빌드 도구 */
  stack: string[];
  exposes: string[];
  /** workspace에 소스가 없는 remote인지 */
  isExternal: boolean;
  /** 정적으로 읽지 못한 remotes와 exposes 설정 */
  unreadable: string[];
  remotes: { alias: string; dir: string }[];
}
/** detail은 git이나 TypeScript가 남긴 문구라 번역하지 않는다. */
export interface Problem {
  kind: 'git' | 'check';
  detail: string;
}
export type Response =
  | { type: 'apps'; apps: AppIndex[]; remotes: string[] }
  | { type: 'report'; report: Report }
  | { type: 'state'; busy: boolean; problems: Problem[] };

const [root, ref, settings] = process.argv.slice(2) as [string, string, string | undefined];
const checker = new Checker(root, settings ? (JSON.parse(settings) as CheckerSettings) : {});
const send = (message: Response) => process.send!(message);

let apps: FederationApp[] = [];
/** 검사할 remote 폴더 */
const pending = new Set<string>();
/** 사용처를 한 번이라도 보낸 remote 폴더 */
const shown = new Set<string>();
const failures = new Map<string, Problem>();
let running = false;
let baseOverlay: Overlay | undefined;

const inside = (dir: string, file: string) => file.startsWith(`${dir}/`);
const remotes = () => apps.filter((app) => app.exposes.size || app.isExternal);
const contains = (remote: FederationApp, file: string) => {
  const sources = checker.sourcesOf(remote.dir);
  if (inside(remote.dir, file) || sources?.has(file)) return true;
  // 아직 remote가 쓰는 파일을 모르면, 어느 앱에도 속하지 않는 공용 파일과 이 remote가 쓰는 다른 remote의 파일은 관련 있다고 본다.
  if (sources) return false;
  const nested = nestedRemotes(remote, apps);
  return apps.every((app) => nested.has(app) || !inside(app.dir, file));
};

process.on('message', (request: Request) => {
  const configChanged = !request.files || request.files.some(isConfigFile);
  apps = checker.apps(undefined, !configChanged && !request.structural);
  baseOverlay = undefined;
  const hosts = new Map(remotes().map((remote) => [remote.dir, hostsOf(remote, apps)]));
  send({
    type: 'apps',
    remotes: [...hosts.keys()],
    apps: apps.map((app) => ({
      dir: app.dir,
      name: app.name,
      stack: stackOf(app, ts.sys),
      exposes: [...app.exposes.keys()],
      isExternal: !!app.isExternal,
      unreadable: [...app.unreadableRemotes, ...app.unreadable],
      remotes: [...hosts].flatMap(([dir, users]) =>
        users.filter((user) => user.app === app).flatMap(({ aliases }) => aliases.map((alias) => ({ alias, dir }))),
      ),
    })),
  });
  const files = configChanged ? undefined : request.files;
  for (const remote of remotes()) {
    const affected = (file: string) => contains(remote, file) || hosts.get(remote.dir)!.some(({ app }) => inside(app.dir, file));
    if (!files || files.some(affected)) pending.add(remote.dir);
  }
  void run();
});
process.on('disconnect', () => process.exit());

async function run() {
  if (running) return;
  running = true;
  send({ type: 'state', busy: pending.size > 0, problems: [...failures.values()] });
  // 타입 검사보다 훨씬 빨리 찾는 사용처부터 모두 보낸다.
  for (const dir of pending) {
    if (shown.has(dir)) continue;
    shown.add(dir);
    baseOverlay ??= base();
    check(dir, new Map());
    if (!baseOverlay.size) pending.delete(dir); // 바뀐 것이 없어 이미 최종 결과다.
  }
  while (pending.size) {
    const against = (baseOverlay ??= base());
    // 직접 고친 remote의 결과를 가장 먼저 보여준다.
    const edited = [...pending].find((dir) => [...against.keys()].some((file) => inside(dir, file)));
    const dir = edited ?? pending.values().next().value!;
    pending.delete(dir);
    check(dir, against);
    // 그사이 들어온 요청을 먼저 받아 같은 검사를 합친다.
    await new Promise((resolve) => setImmediate(resolve));
  }
  running = false;
  send({ type: 'state', busy: false, problems: [...failures.values()] });
}

function check(dir: string, against: Overlay) {
  try {
    send({ type: 'report', report: checker.check(dir, against, { apps, skipUnchanged: true }) });
    failures.delete(dir);
  } catch (error) {
    failures.set(dir, { kind: 'check', detail: (error as Error).message });
  }
}

function base(): Overlay {
  try {
    const overlay = gitBase(root, ref);
    failures.delete('git');
    return overlay;
  } catch (error) {
    const reason = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    failures.set('git', { kind: 'git', detail: `${ref}: ${reason}` });
    return new Map();
  }
}
