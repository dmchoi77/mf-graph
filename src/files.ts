import { statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

/** File contents that override the disk. undefined means the file does not exist. */
export type Overlay = ReadonlyMap<string, string | undefined>;

export interface FileSystem extends ts.System {
  /** A value that changes with the content, or undefined if there is no file. Once read, it stays the same for the lifetime of this object. */
  stamp(path: string): string | undefined;
}

/** Component files TypeScript cannot read. The script of 'App.vue' is read under the name 'App.vue.ts'. */
export const COMPONENTS = ['.vue', '.svelte', '.astro', '.gts', '.gjs'];

/** 'App.vue.ts' → 'App.vue'. Other files are left as they are. */
export function sourcePath(path: string): string {
  return COMPONENTS.some((extension) => path.endsWith(`${extension}.ts`)) ? path.slice(0, -'.ts'.length) : path;
}

/** Replaces everything but the scripts with spaces so that positions stay the same. */
function scriptOf(path: string, text: string): string {
  const blank = (part: string) => part.replace(/[^\r\n]/g, ' ');
  if (/\.g[jt]s$/.test(path)) return text.replace(/<template\b[^>]*>[\s\S]*?<\/template>/g, blank);
  let end = 0;
  let script = '';
  const blocks = path.endsWith('.astro') ? /(^\s*---)([\s\S]*?)\n---/g : /(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/script>/g;
  for (const { index, 1: open, 2: body } of text.matchAll(blocks)) {
    const start = index + open!.length;
    script += blank(text.slice(end, start)) + body;
    end = start + body!.length;
  }
  return script + blank(text.slice(end));
}

/** The overlay as if the folders had already been in their new place. Relative paths that lead out of a moved folder are adjusted. */
export function moveFolders(overlay: Overlay, folders: ReadonlyMap<string, string>): Overlay {
  const moved = (path: string) => {
    const folder = [...folders].find(([from]) => path.startsWith(`${from}/`));
    return folder ? folder[1] + path.slice(folder[0].length) : path;
  };
  const result = new Map(overlay);
  for (const [file, text] of overlay) {
    const to = moved(file);
    if (to === file || text === undefined) continue;
    result.set(to, text.replace(/(['"`])(\.\.?(?:\/[^'"`\n]*)?)\1/g, (all, quote: string, path: string) => {
      const target = resolve(dirname(file), path);
      const after = relative(dirname(to), moved(target));
      if (after === relative(dirname(file), target)) return all;
      return quote + (after.startsWith('.') ? after : `./${after}`) + quote;
    }));
  }
  return result;
}

/** A ts.System that looks at the overlay before the disk. */
export function overlaySystem(overlay: Overlay): FileSystem {
  const stamps = new Map<string, string | undefined>();
  const readStamp = (path: string) => {
    if (overlay.has(path)) return overlay.get(path) === undefined ? undefined : ts.sys.createHash!(overlay.get(path)!);
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat && `${stat.mtimeMs}:${stat.size}`;
  };
  const read = (path: string, encoding?: string) => (overlay.has(path) ? overlay.get(path) : ts.sys.readFile(path, encoding));
  return {
    ...ts.sys,
    fileExists: (path) => (overlay.has(path) ? overlay.get(path) !== undefined : ts.sys.fileExists(path)),
    readFile: (path, encoding) => {
      const text = read(path, encoding);
      const source = sourcePath(path);
      if (text !== undefined || source === path) return text;
      const component = read(source, encoding);
      return component === undefined ? undefined : scriptOf(source, component);
    },
    directoryExists: (path) =>
      ts.sys.directoryExists(path) ||
      [...overlay].some(([file, text]) => text !== undefined && file.startsWith(`${path}/`)),
    readDirectory: (path, extensions, exclude, include, depth) => {
      const files = ts.sys.readDirectory(path, extensions, exclude, include, depth).filter((file) => overlay.get(file) !== undefined || !overlay.has(file));
      if (exclude || include) return files;
      // When reading a whole folder, include files that are only in the overlay because they have since been deleted.
      const added = [...overlay].filter(([file, text]) => text !== undefined && file.startsWith(`${path}/`) && extensions?.some((extension) => file.endsWith(extension)));
      return [...new Set([...files, ...added.map(([file]) => file)])];
    },
    stamp: (path) => {
      if (!stamps.has(path)) stamps.set(path, readStamp(path) ?? (sourcePath(path) === path ? undefined : readStamp(sourcePath(path))));
      return stamps.get(path);
    },
  };
}
