import ts from 'typescript';
import { Checker, hostsOf, nestedRemotes, type CheckerSettings, type Location, type Report } from './check.ts';
import { isConfigFile, stackOf, type FederationApp } from './federation.ts';
import { gitBase } from './git.ts';
import type { Overlay } from './files.ts';

/** Without files, everything is checked again. Set structural if files were added or removed. */
export type Request = { files?: string[]; structural?: boolean };
export interface AppIndex {
  dir: string;
  name: string;
  /** UI library and build tool */
  stack: string[];
  exposes: string[];
  /** Whether this is a remote with no source in the workspace */
  isExternal: boolean;
  /** Entries of remotes and exposes in the config that could not be read statically */
  unreadable: string[];
  /** Calls of loadRemote whose remote is unknown because the name is not a string literal */
  computedLoads: Location[];
  remotes: { alias: string; dir: string }[];
}
/** detail comes from git or TypeScript, so it is not translated. */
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
/** Folders of the remotes found by the previous request */
let known = new Set<string>();
/** Folders of the remotes to check */
const pending = new Set<string>();
/** Folders of the remotes whose uses have been sent at least once */
const shown = new Set<string>();
const failures = new Map<string, Problem>();
let running = false;
let baseOverlay: Overlay = new Map();

const inside = (dir: string, file: string) => file.startsWith(`${dir}/`);
const remotes = () => apps.filter((app) => app.isRemote || app.isExternal);
const contains = (remote: FederationApp, file: string) => {
  const sources = checker.sourcesOf(remote.dir);
  if (inside(remote.dir, file) || sources?.has(file)) return true;
  // Until the files a remote uses are known, treat shared files outside every app and files of the other remotes it uses as related.
  if (sources) return false;
  const nested = nestedRemotes(remote, apps);
  return apps.every((app) => nested.has(app) || !inside(app.dir, file));
};

process.on('message', (request: Request) => {
  const configChanged = !request.files || request.files.some(isConfigFile);
  baseOverlay = base();
  apps = checker.apps(undefined, !configChanged && !request.structural, baseOverlay);
  const hosts = new Map(remotes().map((remote) => [remote.dir, hostsOf(remote, apps)]));
  send({
    type: 'apps',
    remotes: [...hosts.keys()],
    apps: [...apps, ...checker.runtimeHosts(apps)].map((app) => ({
      dir: app.dir,
      name: app.name,
      stack: stackOf(app, ts.sys),
      exposes: [...app.exposes.keys()],
      isExternal: !!app.isExternal,
      unreadable: [...app.unreadableRemotes, ...app.unreadable],
      computedLoads: app.isExternal ? [] : checker.computedLoads(app),
      remotes: [...hosts].flatMap(([dir, users]) =>
        users.filter((user) => user.app === app).flatMap(({ aliases }) => aliases.map((alias) => ({ alias, dir }))),
      ),
    })),
  });
  const files = configChanged ? undefined : request.files;
  for (const remote of remotes()) {
    const affected = (file: string) => contains(remote, file) || hosts.get(remote.dir)!.some(({ app }) => inside(app.dir, file));
    if (!files || !known.has(remote.dir) || files.some(affected)) pending.add(remote.dir);
  }
  known = new Set(hosts.keys());
  void run();
});
process.on('disconnect', () => process.exit());

async function run() {
  if (running) return;
  running = true;
  send({ type: 'state', busy: pending.size > 0, problems: [...failures.values()] });
  // Send all uses first, since finding them is much faster than type checking.
  for (const dir of pending) {
    if (shown.has(dir)) continue;
    shown.add(dir);
    check(dir, new Map());
    if (!baseOverlay.size) pending.delete(dir); // Nothing changed, so this is already the final result.
  }
  while (pending.size) {
    const against = baseOverlay;
    // Show the result of a remote that was edited directly first.
    const edited = [...pending].find((dir) => [...against.keys()].some((file) => inside(dir, file)));
    const dir = edited ?? pending.values().next().value!;
    pending.delete(dir);
    check(dir, against);
    // Receive requests that arrived in the meantime first, so that identical checks are merged.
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
