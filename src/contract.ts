import { dirname, extname, join, resolve } from 'node:path';
import ts from 'typescript';
import type { FederationApp } from './federation.ts';
import { COMPONENTS, type FileSystem } from './files.ts';

/** remote의 tsconfig로 만든, expose별 공개 타입. */
export interface Contract {
  /** expose 키 → 가상 .d.ts 경로 */
  entries: Map<string, string>;
  /** 가상 .d.ts 경로 → 내용. expose에서 타입으로 도달하는 파일만 있다. */
  files: Map<string, string>;
  /** 경로를 읽지 못했거나 타입을 만들 수 없는 expose */
  untyped: Set<string>;
  /** 가상 .d.ts 안의 import를 remote 기준으로 해석한다. 가상 파일이 아니면 undefined. */
  resolve(specifier: string, containingFile: string): ts.ResolvedModuleWithFailedLookupLocations | undefined;
}
export interface RemoteProgram {
  /** remote를 이루는 소스(node_modules 제외) */
  sources: Set<string>;
  /**
   * outside가 true면 remote 폴더 밖의 공용 소스도 이 시점의 타입으로 고정한다.
   * false면 host와 같은 원본을 쓰게 해, 같은 클래스나 symbol이 서로 다른 타입으로 취급되지 않게 한다.
   */
  contract(outside: boolean): Contract;
}

/** 파일 → 최근 내용별 파싱 결과. base와 current가 같은 파일의 다른 내용을 번갈아 쓴다. */
export type SourceCache = Map<string, Map<string, ts.SourceFile>>;
const MAX_VERSIONS = 3;

/** 이전 프로그램과, 그때의 파일 상태 */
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

/** remote 자신과, 거기서 import를 따라 닿는 다른 remote */
export interface LinkedApp {
  app: FederationApp;
  /** import에 쓰는 alias → remote */
  remotes: Map<string, FederationApp>;
  /** 이 앱의 파일에 있는 import를 해석할 설정. 읽지 못했으면 undefined. */
  options: ts.CompilerOptions | undefined;
}

/** generation은 파일이 생기거나 없어질 때마다 달라진다. linked는 app이 다른 remote를 쓸 때만 준다. */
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
  // JS는 추론된 타입이 실제 계약보다 엄격해 오탐을 만들므로 checkJs를 켠 경우만 쓴다.
  const isTyped = (source: string) => options.checkJs || !/\.[cm]?jsx?$/.test(source);
  const typed = [...exposed.values()].filter(isTyped);

  const owners = linked.toSorted((a, b) => b.app.dir.length - a.app.dir.length);
  const ownerOf = (file: string) => owners.find((owner) => file.startsWith(`${owner.app.dir}/`));
  /** 다른 remote의 import면 그 expose의 소스 */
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
    // 외부 라이브러리로 표시된 소스는 타입을 내보내지 않는다. symlink로 연결된 workspace 패키지는 외부가 아니다.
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
        // host에 `declare module 'ui/…'`가 있으면 그것이 우선하므로, 다른 remote의 import는 소스 경로로 바꾼다.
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

/** 바뀐 것이 없으면 이전 프로그램을 그대로 쓰고, 있으면 이전 것을 재사용해 새로 만든다. */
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
  // 파일이나 expose가 생기거나 없어지면 이전의 모듈 해석 결과를 버린다.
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

/** expose의 공개 타입 전체(따라 들어가는 내부 타입 포함). 타입이 없으면 undefined. */
export function exposeText(contract: Contract, key: string): string | undefined {
  const entry = contract.entries.get(key);
  if (!entry) return undefined;
  const reached = new Set([entry]);
  for (const file of reached) {
    for (const specifier of importsOf(contract.files.get(file)!)) {
      const target = contract.resolve(specifier, file)?.resolvedModule?.resolvedFileName;
      if (target && contract.files.has(target)) reached.add(target);
    }
  }
  return [...reached].sort().map((file) => `${file}\n${contract.files.get(file)}`).join('\n');
}

/** `declare module 'cart/…'`는 실제 타입보다 우선하므로, 위치를 유지한 채 지운다. */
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

/** 'cart/Button' → 'Button', 'cart' → '', 무관한 specifier → undefined. Vite의 '?…' 옵션은 뺀다. */
export function exposeKey(specifier: string, aliases: string[]): string | undefined {
  for (const alias of aliases) {
    if (specifier === alias) return '';
    if (specifier.startsWith(`${alias}/`)) return specifier.slice(alias.length + 1).replace(/\?.*$/, '');
  }
  return undefined;
}

/** 여러 tsconfig 중 expose한 파일이 속한 것 */
export function configOf(app: FederationApp, configs: readonly ts.ParsedCommandLine[], sys: ts.System): ts.ParsedCommandLine {
  const sources = [...app.exposes.keys()].map((key) => resolveExpose(app, key, sys));
  return configs.find(({ fileNames }) => sources.some((source) => source && fileNames.includes(source))) ?? configs[0]!;
}

/** expose가 가리키는 실제 파일. 없으면 undefined. */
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

/** 앱을 검사할 tsconfig들. references만 있으면 참조된 설정을, TS 설정이 없는 JS 앱이면 기본 설정을 쓴다. */
export function readTsConfigs(app: FederationApp, sys: ts.System, customConditions: readonly string[] = []): ts.ParsedCommandLine[] {
  const host = { ...sys, onUnRecoverableConfigFileDiagnostic: () => {} };
  const extensions = COMPONENTS.map((extension) => ({ extension, isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }));
  const parse = (path: string): ts.ParsedCommandLine[] => {
    const config = ts.getParsedCommandLineOfConfigFile(path, undefined, host, undefined, undefined, extensions);
    if (!config) return [];
    config.fileNames = config.fileNames.filter((file) => file.startsWith(`${app.dir}/`));
    if (config.fileNames.length) return [config];
    return (config.projectReferences ?? []).flatMap((reference) => parse(ts.resolveProjectReferencePath(reference)));
  };
  let configs: ts.ParsedCommandLine[] = [];
  for (let dir = app.dir; dir.startsWith(app.root) && !configs.length; dir = dirname(dir)) {
    const path = join(dir, 'tsconfig.json');
    if (sys.fileExists(path)) configs = parse(path);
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
 * 앱이 쓰는 workspace 패키지의 exports에서 TypeScript 소스를 가리키는 조건.
 * 이 조건이 없으면 오래됐을 수 있는 빌드 결과물의 타입을 읽는다.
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

/** 앱에서 name을 import할 때 쓰이는 패키지 폴더 */
export function findPackage(name: string, app: FederationApp, sys: ts.System): string | undefined {
  for (let dir = app.dir; dir.startsWith(app.root); dir = dirname(dir)) {
    const path = join(dir, 'node_modules', name);
    if (sys.directoryExists(path)) return path;
  }
  return undefined;
}

/** 내용이 같은 파일은 cache에서 재사용한다. 같은 options를 쓰는 프로그램끼리만 cache를 공유해야 한다. */
export function createHost(options: ts.CompilerOptions, sys: FileSystem, cache: SourceCache): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  host.fileExists = sys.fileExists;
  host.readFile = sys.readFile;
  host.directoryExists = sys.directoryExists;
  host.getSourceFile = (path, languageVersion) => {
    const stamp = sys.stamp(path);
    if (stamp === undefined) return undefined;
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
