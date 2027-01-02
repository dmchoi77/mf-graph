import { dirname, extname, join, resolve } from 'node:path';
import ts from 'typescript';
import type { FederationApp } from './federation.ts';
import { COMPONENTS, sourcePath, type FileSystem } from './files.ts';

/** Public types of each expose, generated with the tsconfig of the remote. */
export interface Contract {
  /** Expose key → virtual .d.ts path */
  entries: Map<string, string>;
  /** Virtual .d.ts path → content. Only has files whose types are reachable from an expose. */
  files: Map<string, string>;
  /** Exposes whose path could not be read or whose types could not be generated */
  untyped: Set<string>;
  /** Resolves an import inside a virtual .d.ts from the point of view of the remote. undefined if the file is not virtual. */
  resolve(specifier: string, containingFile: string): ts.ResolvedModuleWithFailedLookupLocations | undefined;
}
export interface RemoteProgram {
  /** Sources that make up the remote, without node_modules */
  sources: Set<string>;
  /**
   * When true, outside also pins shared sources outside the remote folder to their types at this point in time.
   * When false, the host uses the same originals, so that one class or symbol is not treated as two different types.
   */
  contract(outside: boolean): Contract;
}

/** File → recent parse results by content. The base and the current state alternate between different contents of the same file. */
export type SourceCache = Map<string, Map<string, ts.SourceFile>>;
const MAX_VERSIONS = 3;

/** The previous program and the state of its files */
export interface ProgramSlot {
  program?: ts.Program;
  key?: string;
  stamps?: Map<string, string | undefined>;
}
export interface RemoteState {
  cache: SourceCache;
  current: ProgramSlot & { remote?: RemoteProgram };
  base: ProgramSlot & { remote?: RemoteProgram };
}

export const VIRTUAL_SUFFIX = '.mf-contract.d.ts';

/** The remote itself and the other remotes its imports lead to */
export interface LinkedApp {
  app: FederationApp;
  /** Alias used in imports → remote */
  remotes: Map<string, FederationApp>;
  /** The config that resolves imports in files of this app. undefined if it could not be read. */
  options: ts.CompilerOptions | undefined;
}

/** generation changes whenever a file is added or removed. linked is passed only when app uses other remotes. */
export function openRemote(
  app: FederationApp,
  configs: readonly ts.ParsedCommandLine[],
  sys: FileSystem,
  state: RemoteState,
  slot: RemoteState['current'],
  generation: number,
  linked: readonly LinkedApp[] = [],
): RemoteProgram {
  const exposed = new Map<string, string>();
  for (const key of app.exposes.keys()) {
    const source = resolveExpose(app, key, sys);
    if (source) exposed.set(key, source);
  }
  const config = configOf(app, configs, sys);
  const options: ts.CompilerOptions = { ...declarationOptions(config.options), noCheck: true };
  // Inferred types of JS are stricter than the actual contract and cause false positives, so use them only when checkJs is on.
  const isTyped = (source: string) => options.checkJs || !/\.[cm]?jsx?$/.test(source);
  const typed = [...exposed.values()].filter(isTyped);

  const owners = linked.toSorted((a, b) => b.app.dir.length - a.app.dir.length);
  const ownerOf = (file: string) => owners.find((owner) => file.startsWith(`${owner.app.dir}/`));
  /** The source of the expose if this imports another remote */
  const remoteSource = (specifier: string, file: string): string | undefined => {
    for (const [alias, target] of ownerOf(file)?.remotes ?? []) {
      const key = exposeKey(specifier, [alias]);
      const source = key === undefined ? undefined : resolveExpose(target, key, sys);
      if (source && isTyped(source) && /\.[cm]?[jt]sx?$/.test(source)) return source;
    }
    return undefined;
  };
  const linkKey = JSON.stringify(linked.map(({ app, remotes }) => [app.dir, [...app.exposes], [...remotes].map(([alias, { dir }]) => [alias, dir])]));
  const isAmbient = (path: string) => linked.length > 0 && path.endsWith('.d.ts') && !path.includes('/node_modules/');
  const view: FileSystem = {
    ...sys,
    stamp: (path) => {
      const stamp = sys.stamp(path);
      return stamp && isAmbient(path) ? stamp + linkKey : stamp;
    },
    readFile: (path) => {
      const text = sys.readFile(path);
      return text !== undefined && isAmbient(path) ? removeAmbientRemotes(path, text, (specifier) => remoteSource(specifier, path) !== undefined) : text;
    },
  };
  const host = createHost(options, view, state.cache);
  const ambient = config.fileNames.filter((file) => file.endsWith('.d.ts'));
  const roots = [...new Set([...typed, ...ambient])];
  const key = JSON.stringify([generation, roots, options, [...app.exposes], linkKey]);
  const previous = slot.program;
  const moduleCaches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();
  const resolve = (specifier: string, file: string, mode?: ts.ResolutionMode, redirect?: ts.ResolvedProjectReference): ts.ResolvedModuleWithFailedLookupLocations => {
    const remote = linked.length ? remoteSource(specifier, file) : undefined;
    if (remote) return { resolvedModule: { resolvedFileName: remote, extension: /\.d\.[cm]?ts$/.test(remote) ? ts.Extension.Dts : extname(remote), isExternalLibraryImport: false } };
    const owner = ownerOf(file);
    const scope = owner && owner.app.dir !== app.dir && owner.options ? owner.options : options;
    const moduleCache = moduleCaches.get(scope) ?? ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, scope);
    moduleCaches.set(scope, moduleCache);
    const result = ts.resolveModuleName(specifier, file, scope, host, moduleCache, redirect, mode);
    const target = result.resolvedModule;
    // Sources marked as external libraries emit no types. Workspace packages linked by symlink are not external.
    if (!target?.isExternalLibraryImport || target.resolvedFileName.includes('/node_modules/')) return result;
    return { ...result, resolvedModule: { ...target, isExternalLibraryImport: false } };
  };
  host.resolveModuleNameLiterals = (literals, file, redirect, opts, source) =>
    literals.map((literal) => resolve(literal.text, file, ts.getModeForUsageLocation(source, literal, opts), redirect));
  const program = reuseProgram(slot, key, roots, options, host, view);
  if (slot.remote && program === previous) return slot.remote;
  const isSource = (source: ts.SourceFile) => !source.fileName.includes('/node_modules/') && !program.isSourceFileDefaultLibrary(source);

  const contracts = new Map<boolean, Contract>();
  return (slot.remote = {
    sources: new Set(program.getSourceFiles().filter(isSource).map((source) => source.fileName)),
    contract(outside) {
      const known = contracts.get(outside);
      if (known) return known;
      const files = new Map<string, string>();
      const include = (fileName: string): string | undefined => {
        const source = program.getSourceFile(fileName);
        if (!source || !isSource(source) || !(outside || source.fileName.startsWith(`${app.dir}/`) || ownerOf(source.fileName))) return undefined;
        const virtual = source.fileName + VIRTUAL_SUFFIX;
        if (files.has(virtual)) return virtual;
        let text = source.isDeclarationFile ? source.text : emitDeclaration(program, source);
        if (text === undefined) return undefined;
        // A `declare module 'ui/…'` in the host would take precedence, so turn imports of other remotes into source paths.
        for (const specifier of linked.length ? new Set(importsOf(text)) : []) {
          const remote = remoteSource(specifier, source.fileName);
          if (remote) text = text.replaceAll(`'${specifier}'`, `'${remote}'`).replaceAll(`"${specifier}"`, `"${remote}"`);
        }
        files.set(virtual, text);
        for (const specifier of importsOf(text)) {
          const target = program.getSourceFile(specifier)?.fileName ?? resolve(specifier, source.fileName).resolvedModule?.resolvedFileName;
          if (target) include(target);
        }
        return virtual;
      };
      const entries = new Map<string, string>();
      const untyped = new Set([...app.exposes].filter(([, path]) => path === undefined).map(([key]) => key));
      for (const [key, source] of exposed) {
        const virtual = typed.includes(source) ? include(source) : undefined;
        if (virtual) entries.set(key, virtual);
        else untyped.add(key);
      }
      const contract: Contract = {
        entries,
        files,
        untyped,
        resolve(specifier, containingFile) {
          if (!files.has(containingFile)) return undefined;
          if (files.has(specifier + VIRTUAL_SUFFIX)) return resolvedTo(specifier + VIRTUAL_SUFFIX);
          const result = resolve(specifier, containingFile.slice(0, -VIRTUAL_SUFFIX.length));
          const virtual = result.resolvedModule && result.resolvedModule.resolvedFileName + VIRTUAL_SUFFIX;
          return virtual && files.has(virtual) ? resolvedTo(virtual) : result;
        },
      };
      contracts.set(outside, contract);
      return contract;
    },
  });
}

/** Returns the previous program if nothing changed, or else creates a new one that reuses it. */
export function reuseProgram(
  slot: ProgramSlot,
  key: string,
  roots: readonly string[],
  options: ts.CompilerOptions,
  host: ts.CompilerHost,
  sys: FileSystem,
): ts.Program {
  const sameShape = slot.key === key;
  if (slot.program && sameShape && [...slot.stamps!].every(([file, stamp]) => sys.stamp(file) === stamp)) return slot.program;
  // When a file or an expose is added or removed, discard the previous module resolutions.
  host.hasInvalidatedResolutions = () => !sameShape;
  slot.program = ts.createProgram(roots, options, host, slot.program);
  slot.key = key;
  slot.stamps = new Map(slot.program.getSourceFiles().map(({ fileName }) => [fileName, sys.stamp(fileName)]));
  return slot.program;
}

export const declarationOptions = (options: ts.CompilerOptions): ts.CompilerOptions => ({
  ...options,
  noEmit: false,
  declaration: true,
  emitDeclarationOnly: true,
  noEmitOnError: false,
  declarationMap: false,
  isolatedDeclarations: false,
  composite: false,
  incremental: false,
  tsBuildInfoFile: undefined,
  skipLibCheck: true,
});

const emitted = new WeakMap<ts.Program, Map<ts.SourceFile, string | undefined>>();

export function emitDeclaration(program: ts.Program, source: ts.SourceFile): string | undefined {
  const known = emitted.get(program) ?? new Map<ts.SourceFile, string | undefined>();
  emitted.set(program, known);
  if (!known.has(source)) {
    let text: string | undefined;
    program.emit(source, (_, output) => (text = output), undefined, true);
    known.set(source, text);
  }
  return known.get(source);
}

export const importsOf = (text: string): string[] => ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName);

export function sameContract(a: Contract, b: Contract): boolean {
  const same = (x: Map<string, string>, y: Map<string, string>) => x.size === y.size && [...x].every(([key, value]) => y.get(key) === value);
  return same(a.entries, b.entries) && same(a.files, b.files);
}

/** All public types of the expose, including the internal types they refer to. undefined if it has no types. */
export function exposeText(contract: Contract, key: string): string | undefined {
  const reached = exposeFiles(contract, key);
  return reached.length ? reached.toSorted().map((file) => `${file}\n${contract.files.get(file)}`).join('\n') : undefined;
}

const reachedFiles = new WeakMap<Contract, Map<string, string[]>>();

/** The virtual files that make up the public types of the expose, starting with its own. Empty if it has no types. */
function exposeFiles(contract: Contract, key: string): readonly string[] {
  const known = reachedFiles.get(contract) ?? new Map<string, string[]>();
  reachedFiles.set(contract, known);
  if (known.has(key)) return known.get(key)!;
  const entry = contract.entries.get(key);
  const reached = new Set(entry ? [entry] : []);
  for (const file of reached) {
    for (const specifier of importsOf(contract.files.get(file)!)) {
      const target = contract.resolve(specifier, file)?.resolvedModule?.resolvedFileName;
      if (target && contract.files.has(target)) reached.add(target);
    }
  }
  known.set(key, [...reached]);
  return known.get(key)!;
}

/** How the public types in one file changed */
export interface TypeChange {
  /** The actual source file */
  file: string;
  /** The file the expose pointed to at the base, if it points to another one now */
  movedFrom?: string;
  /** true if the file no longer exists */
  isDeleted?: boolean;
  /** The exposes whose types include this file */
  exposes: string[];
  /**
   * Changed lines starting with '+' or '-', with a few lines starting with ' ' around them. An empty string stands for lines that were left out.
   * Empty if the file was only moved.
   */
  lines: string[];
}

/** What changed in the public types of the exposes. A file that several exposes share is listed once. */
export function typeChanges(before: Contract, after: Contract, keys: Iterable<string>, sys: ts.System): TypeChange[] {
  const actual = (file: string) => sourcePath(file.slice(0, -VIRTUAL_SUFFIX.length));
  const changes = new Map<string, TypeChange>();
  for (const key of keys) {
    const [old, now] = [exposeFiles(before, key), exposeFiles(after, key)];
    const [from, to] = [old[0], now[0]!];
    const pairs = new Map<string, string | undefined>([...now, ...old].map((file) => [file, file]));
    // Compare the old and the new file of an expose with each other, unless one of them is still part of its types, as with a file that re-exports the other.
    const isMoved = from !== undefined && from !== to && !old.includes(to) && !now.includes(from);
    if (isMoved) pairs.delete(from);
    if (isMoved || !from) pairs.set(to, from);
    for (const [file, previous] of pairs) {
      const id = `${previous}\0${file}`;
      const known = changes.get(id);
      if (known) known.exposes.push(key);
      else {
        changes.set(id, {
          file: actual(file), exposes: [key], lines: diffLines(previous && before.files.get(previous), after.files.get(file)),
          ...(previous && previous !== file ? { movedFrom: actual(previous) } : {}),
          ...(sys.fileExists(actual(file)) ? {} : { isDeleted: true }),
        });
      }
    }
  }
  return [...changes.values()].filter(({ lines, movedFrom }) => lines.length || movedFrom);
}

const CONTEXT = 2;
const MAX_DIFF_LINES = 200;
/** Lines removed or added in a row beyond this are left out, so that a long removal does not hide what replaced it. */
const MAX_RUN = 50;
/** Above this number of changed lines, show everything between the first and the last one as replaced. */
const MAX_EDITS = 1000;

function diffLines(before = '', after = ''): string[] {
  if (before === after) return [];
  const isClosed = [before, after].every((text) => !text || text.endsWith('\n'));
  const [a, b] = [before, after].map((text) => (text ? (isClosed ? text.slice(0, -1) : text).split('\n') : [])) as [string[], string[]];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let same = 0;
  while (same < a.length - start && same < b.length - start && a.at(-1 - same) === b.at(-1 - same)) same++;
  const end = a.length - same;
  const mark = (sign: string, lines: string[]) => lines.map((line) => sign + line);
  const all = [...mark(' ', a.slice(Math.max(0, start - CONTEXT), start)), ...editLines(a.slice(start, end), b.slice(start, b.length - same)), ...mark(' ', a.slice(end, end + CONTEXT))];

  const shown: string[] = [];
  const leaveOut = () => shown.at(-1) !== '' && shown.push('');
  for (let from = 0, to = 0; from < all.length; from = to) {
    const sign = all[from]![0];
    while (to < all.length && all[to]![0] === sign) to++;
    const isContext = sign === ' ' && from > 0 && to < all.length;
    const [head, tail] = isContext ? [CONTEXT, CONTEXT] : [MAX_RUN, 0];
    for (let index = from; index < to; index++) {
      if (index < from + head || index >= to - tail) shown.push(all[index]!);
      else leaveOut();
    }
  }
  return shown.length > MAX_DIFF_LINES ? [...shown.slice(0, MAX_DIFF_LINES), ''] : shown;
}

/** The shortest list of removed, added and unchanged lines that turns old into now (Myers' algorithm) */
function editLines(old: string[], now: string[]): string[] {
  const limit = Math.min(MAX_EDITS, old.length + now.length);
  /** Diagonal (x - y) + limit + 1 → the furthest line of old reached with this many edits */
  const furthest = new Int32Array(2 * limit + 3);
  const at = (diagonal: number, from: Int32Array = furthest) => from[diagonal + limit + 1]!;
  const isAdded = (diagonal: number, edits: number, from: Int32Array = furthest) => diagonal === -edits || (diagonal !== edits && at(diagonal - 1, from) < at(diagonal + 1, from));
  const history: Int32Array[] = [];
  for (let edits = 0; edits <= limit; edits++) {
    history.push(furthest.slice());
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      let x = isAdded(diagonal, edits) ? at(diagonal + 1) : at(diagonal - 1) + 1;
      while (x < old.length && x - diagonal < now.length && old[x] === now[x - diagonal]) x++;
      furthest[diagonal + limit + 1] = x;
      if (x < old.length || x - diagonal < now.length) continue;

      const lines: string[] = [];
      let y = x - diagonal;
      for (let step = edits; step >= 0; step--) {
        const from = history[step]!;
        const added = isAdded(x - y, step, from);
        const previous = step ? (added ? at(x - y + 1, from) : at(x - y - 1, from)) : 0;
        const startX = step ? (added ? previous : previous + 1) : 0;
        while (x > startX) {
          lines.push(` ${old[--x]}`);
          y--;
        }
        if (!step) break;
        if (added) lines.push(`+${now[--y]}`);
        else lines.push(`-${old[--x]}`);
      }
      return lines.reverse();
    }
  }
  return [...old.map((line) => `-${line}`), ...now.map((line) => `+${line}`)];
}

/** `declare module 'cart/…'` takes precedence over the actual types, so blank it out without moving anything. */
export function removeAmbientRemotes(path: string, text: string, isRemote: (specifier: string) => boolean): string {
  if (!text.includes('declare module')) return text;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  if (ts.isExternalModule(source)) return text;
  for (const node of source.statements) {
    if (!ts.isModuleDeclaration(node) || !ts.isStringLiteral(node.name) || !isRemote(node.name.text)) continue;
    text = text.slice(0, node.pos) + text.slice(node.pos, node.end).replace(/[^\r\n]/g, ' ') + text.slice(node.end);
  }
  return text;
}

/** 'cart/Button' → 'Button', 'cart' → '', unrelated specifier → undefined. Vite's '?…' options are dropped. */
export function exposeKey(specifier: string, aliases: string[]): string | undefined {
  for (const alias of aliases) {
    if (specifier === alias) return '';
    if (specifier.startsWith(`${alias}/`)) return specifier.slice(alias.length + 1).replace(/\?.*$/, '');
  }
  return undefined;
}

/** The tsconfig, out of several, that the exposed file belongs to */
export function configOf(app: FederationApp, configs: readonly ts.ParsedCommandLine[], sys: ts.System): ts.ParsedCommandLine {
  const sources = [...app.exposes.keys()].map((key) => resolveExpose(app, key, sys));
  return configs.find(({ fileNames }) => sources.some((source) => source && fileNames.includes(source))) ?? configs[0]!;
}

/** The actual file an expose points to. undefined if there is none. */
export function resolveExpose(app: FederationApp, key: string, sys: ts.System): string | undefined {
  const target = app.exposes.get(key);
  if (target === undefined) return undefined;
  const path = resolve(app.dir, target);
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
  const resolved = ts.resolveModuleName(path, app.entries[0]!, options, sys).resolvedModule?.resolvedFileName;
  return resolved ?? (sys.fileExists(path) ? path : undefined);
}

export const resolvedTo = (resolvedFileName: string): ts.ResolvedModuleWithFailedLookupLocations => ({
  resolvedModule: { resolvedFileName, extension: ts.Extension.Dts, isExternalLibraryImport: false },
});

/** The tsconfigs to check the app with: the referenced ones if there are only references, or the default options for a JS app without a TS config. */
export function readTsConfigs(app: FederationApp, sys: ts.System, customConditions: readonly string[] = []): ts.ParsedCommandLine[] {
  const host = { ...sys, onUnRecoverableConfigFileDiagnostic: () => {} };
  const extensions = COMPONENTS.map((extension) => ({ extension, isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }));
  const parse = (path: string, overrides?: ts.CompilerOptions): ts.ParsedCommandLine[] => {
    const config = ts.getParsedCommandLineOfConfigFile(path, overrides, host, undefined, undefined, extensions);
    if (!config) return [];
    config.fileNames = config.fileNames.filter((file) => file.startsWith(`${app.dir}/`));
    if (config.fileNames.length) return [config];
    return (config.projectReferences ?? []).flatMap((reference) => parse(ts.resolveProjectReferencePath(reference), overrides));
  };
  let configs: ts.ParsedCommandLine[] = [];
  for (let dir = app.dir; dir.startsWith(app.root) && !configs.length; dir = dirname(dir)) {
    const path = join(dir, 'tsconfig.json');
    if (!sys.fileExists(path)) continue;
    configs = parse(path);
    if (!configs.length) continue;
    // JS files the tsconfig leaves out get a config of their own, so that the options TS files are checked with do not change.
    const known = new Set(configs.flatMap(({ fileNames }) => fileNames));
    for (const config of parse(path, { allowJs: true })) {
      config.fileNames = config.fileNames.filter((file) => !known.has(file) && !/^(dist|build)\//.test(file.slice(app.dir.length + 1)));
      if (config.fileNames.length) configs.push(config);
    }
  }
  if (!configs.length) {
    const compilerOptions = { allowJs: true, jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: false };
    configs = [ts.parseJsonConfigFileContent({ compilerOptions, exclude: ['node_modules', 'dist', 'build'] }, sys, app.dir, undefined, undefined, undefined, extensions)];
  }
  if (!configs[0]!.fileNames.length) throw new Error(`No source files found in ${app.dir}`);
  for (const config of configs) {
    const { options } = config;
    config.fileNames = config.fileNames.map((file) => (COMPONENTS.some((extension) => file.endsWith(extension)) ? `${file}.ts` : file));
    if (customConditions.length) options.customConditions = [...new Set([...(options.customConditions ?? []), ...customConditions])];
    else options.customConditions ??= sourceConditions(app, sys);
  }
  return configs;
}

const DEFAULT_CONDITIONS = new Set(['types', 'import', 'require', 'node', 'default']);

/**
 * The conditions that point to TypeScript sources in the exports of the workspace packages the app uses.
 * Without them, types are read from build output that may be out of date.
 */
function sourceConditions(app: FederationApp, sys: ts.System): string[] {
  const read = (path: string) => ts.parseConfigFileTextToJson(path, sys.readFile(path) ?? '{}').config ?? {};
  const conditions = new Set<string>();
  const collect = (exports: unknown) => {
    if (!exports || typeof exports !== 'object') return;
    for (const [key, value] of Object.entries(exports)) {
      if (typeof value !== 'string') collect(value);
      else if (!key.startsWith('.') && !DEFAULT_CONDITIONS.has(key) && /(?<!\.d)\.[cm]?tsx?$/.test(value)) conditions.add(key);
    }
  };
  const { dependencies, devDependencies, peerDependencies } = read(join(app.dir, 'package.json'));
  for (const name of Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies })) {
    const installed = findPackage(name, app, sys);
    if (installed && !sys.realpath!(installed).includes('/node_modules/')) collect(read(join(installed, 'package.json')).exports);
  }
  return [...conditions];
}

/** The package folder used when the app imports name */
export function findPackage(name: string, app: FederationApp, sys: ts.System): string | undefined {
  for (let dir = app.dir; dir.startsWith(app.root); dir = dirname(dir)) {
    const path = join(dir, 'node_modules', name);
    if (sys.directoryExists(path)) return path;
  }
  return undefined;
}

/** Reuses files with the same content from the cache. TypeScript stores results that depend on the options in a file, so they are only shared between programs with the same options. */
export function createHost(options: ts.CompilerOptions, sys: FileSystem, cache: SourceCache): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  host.fileExists = sys.fileExists;
  host.readFile = sys.readFile;
  host.directoryExists = sys.directoryExists;
  const optionsKey = ts.sys.createHash!(JSON.stringify(options));
  host.getSourceFile = (path, languageVersion) => {
    if (sys.stamp(path) === undefined) return undefined;
    const stamp = sys.stamp(path) + optionsKey;
    const versions = cache.get(path) ?? new Map<string, ts.SourceFile>();
    cache.set(path, versions);
    const source = versions.get(stamp) ?? ts.createSourceFile(path, sys.readFile(path) ?? '', languageVersion, true);
    versions.delete(stamp);
    versions.set(stamp, source);
    if (versions.size > MAX_VERSIONS) versions.delete(versions.keys().next().value!);
    return source;
  };
  return host;
}
