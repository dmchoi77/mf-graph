import { statSync } from 'node:fs';
import ts from 'typescript';

/** 디스크 위에 덮어쓸 파일 내용. undefined는 "존재하지 않음"을 뜻한다. */
export type Overlay = ReadonlyMap<string, string | undefined>;

export interface FileSystem extends ts.System {
  /** 내용이 바뀌면 달라지는 값. 파일이 없으면 undefined. 한 번 읽은 값은 이 객체가 쓰이는 동안 유지된다. */
  stamp(path: string): string | undefined;
}

/** TypeScript가 읽지 못하는 컴포넌트 파일. 'App.vue'의 스크립트를 'App.vue.ts'라는 이름으로 읽는다. */
export const COMPONENTS = ['.vue', '.svelte', '.astro', '.gts', '.gjs'];

/** 'App.vue.ts' → 'App.vue'. 다른 파일은 그대로 둔다. */
export function sourcePath(path: string): string {
  return COMPONENTS.some((extension) => path.endsWith(`${extension}.ts`)) ? path.slice(0, -'.ts'.length) : path;
}

/** 위치가 달라지지 않도록 스크립트가 아닌 부분을 공백으로 바꾼다. */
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

/** 디스크 대신 overlay를 먼저 보는 ts.System. */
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
      // 폴더 전체를 읽을 때는 overlay에만 있는(지금은 지워진) 파일도 넣는다.
      const added = [...overlay].filter(([file, text]) => text !== undefined && file.startsWith(`${path}/`) && extensions?.some((extension) => file.endsWith(extension)));
      return [...new Set([...files, ...added.map(([file]) => file)])];
    },
    stamp: (path) => {
      if (!stamps.has(path)) stamps.set(path, readStamp(path) ?? (sourcePath(path) === path ? undefined : readStamp(sourcePath(path))));
      return stamps.get(path);
    },
  };
}
