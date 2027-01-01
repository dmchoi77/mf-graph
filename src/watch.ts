import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join, sep } from 'node:path';

const IGNORED = /^(node_modules|dist|@mf-types|\..+)$/;
const SOURCE = /\.([cm]?[jt]sx?|json|vue|svelte|astro|g[jt]s)$/;

/**
 * root 아래 소스가 바뀌면 알린다. structural은 파일이 생기거나 없어졌는지다.
 * Linux의 재귀 감시는 node_modules까지 모두 감시하므로 perDirectory로 소스 폴더만 하나씩 감시한다.
 */
export function watchSources(
  root: string,
  onChange: (files: string[], structural: boolean) => void,
  perDirectory = process.platform === 'linux',
): () => void {
  const files = new Set<string>();
  const watchers = new Map<string, FSWatcher>();
  const changed = new Set<string>();
  let structural = false;
  let timer: NodeJS.Timeout | undefined;

  const mark = (file: string, isStructural: boolean) => {
    changed.add(file);
    structural ||= isStructural;
    clearTimeout(timer);
    timer = setTimeout(() => {
      onChange([...changed], structural);
      changed.clear();
      structural = false;
    }, 150);
  };
  const scan = (dir: string, added: (file: string) => void) => {
    if (perDirectory && !watchers.has(dir)) start(dir);
    for (const entry of list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED.test(entry.name)) scan(path, added);
      } else if (SOURCE.test(entry.name) && !files.has(path)) {
        files.add(path);
        added(path);
      }
    }
  };
  // 운영체제마다 이벤트 종류가 달라, 알고 있던 파일인지와 지금 있는지만 본다.
  const touched = (path: string) => {
    if (path.slice(root.length + 1).split(sep).some((part) => IGNORED.test(part))) return;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return scan(path, (file) => mark(file, true));
    if (stat) {
      if (!SOURCE.test(path)) return;
      mark(path, !files.has(path));
      files.add(path);
      return;
    }
    if (files.delete(path)) return mark(path, true);
    if (SOURCE.test(path)) return;
    for (const [dir, watcher] of watchers) {
      if (dir !== path && !dir.startsWith(path + sep)) continue;
      watcher.close();
      watchers.delete(dir);
    }
    for (const file of files) {
      if (!file.startsWith(path + sep)) continue;
      files.delete(file);
      mark(file, true);
    }
  };
  const start = (dir: string) => {
    const watcher = watch(dir, { recursive: !perDirectory }, (_, name) => name && touched(join(dir, name)));
    watcher.on('error', () => watcher.close()); // 감시하던 폴더가 지워진 경우
    watchers.set(dir, watcher);
  };

  if (!perDirectory) start(root);
  scan(root, () => {});
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
  };
}

/** 훑는 사이에 지워진 폴더는 빈 것으로 본다. */
function list(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
