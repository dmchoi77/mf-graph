import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Overlay } from './files.ts';

const RELEVANT = /\.([cm]?[jt]sx?|json|vue|svelte|astro|g[jt]s)$/;
const MAX_CACHED = 5000;
const contents = new Map<string, string>();

/** An overlay that takes the working tree back to where it branched off ref. */
export function gitBase(root: string, ref: string): Overlay {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const top = git(root, 'rev-parse', '--show-toplevel').trim();
  const commit = git(top, 'merge-base', ref, 'HEAD').trim();
  const show = (path: string) => {
    const key = `${top}\0${commit}:${path}`;
    let text = contents.get(key);
    if (text === undefined) {
      if (contents.size >= MAX_CACHED) contents.clear();
      contents.set(key, (text = git(top, 'show', `${commit}:${path}`)));
    }
    return text;
  };
  const overlay = new Map<string, string | undefined>();

  const changes = git(top, 'diff', '--name-status', '--no-renames', '-z', commit, '--').split('\0');
  for (let i = 0; i + 1 < changes.length; i += 2) {
    const [status, path] = [changes[i]!, changes[i + 1]!];
    if (RELEVANT.test(path)) overlay.set(join(top, path), status === 'A' ? undefined : show(path));
  }
  for (const path of git(top, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')) {
    if (RELEVANT.test(path)) overlay.set(join(top, path), undefined);
  }
  return overlay;
}
