import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join, sep } from 'node:path';

const IGNORED = /^(node_modules|dist|@mf-types|\..+)$/;
const SOURCE = /\.([cm]?[jt]sx?|json|vue|svelte|astro|g[jt]s)$/;

/**
 * Notifies when sources under root change. structural tells whether files were added or removed.
 * On Linux, a recursive watch would include all of node_modules, so perDirectory watches the source folders one by one.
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
  // Event types differ by operating system, so only look at whether the file was known and whether it exists now.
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
    watcher.on('error', () => watcher.close()); // The watched folder was deleted
    watchers.set(dir, watcher);
  };

  if (!perDirectory) start(root);
  scan(root, () => {});
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
  };
}

/** A folder deleted during the scan counts as empty. */
function list(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
