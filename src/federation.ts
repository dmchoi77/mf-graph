import { basename, dirname, join, resolve } from 'node:path';
import ts from 'typescript';

export interface FederationApp {
  name: string;
  /** 설정의 name을 읽지 못해 폴더 이름을 쓴 경우 true */
  nameGuessed: boolean;
  /** name을 `remoteApp${id}`처럼 만들어 쓰면, 만들어질 수 있는 이름의 형태 */
  namePattern?: RegExp;
  dir: string;
  root: string;
  /** 이 앱을 찾아낸 번들러 설정 파일 */
  entries: string[];
  /** expose 키('./' 제거) → 설정에 적힌 경로. 값을 정적으로 읽지 못하면 undefined. */
  exposes: Map<string, string | undefined>;
  /** import에 쓰는 alias → remote 이름 */
  remotes: Map<string, string>;
  /** 정적으로 읽지 못한 exposes 항목 */
  unreadable: string[];
  /** 정적으로 읽지 못한 remotes 항목 */
  unreadableRemotes: string[];
  /** 설정에 remotes가 있는지 */
  isHost: boolean;
  /** Nuxt 앱이면 설정에 적힌 remote alias → remoteComponents에 적힌 expose */
  nuxtRemotes?: Map<string, string[]>;
  /** host의 설정에만 있고 workspace에서 찾지 못한 remote. 소스가 없어 사용처만 알 수 있다. */
  isExternal?: boolean;
}

const SCRIPT_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const CONFIG_NAME = /^(.*(webpack|rspack).*|(rsbuild|vite|next|nuxt|modern|astro|module-?federation)\.config.*)\.[cm]?[jt]s$/i;

/** 바뀌면 앱 구성이나 타입 해석이 통째로 달라질 수 있는 파일 */
export function isConfigFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return CONFIG_NAME.test(name) || /^(package|tsconfig.*)\.json$/.test(name);
}

export function findEntries(root: string, sys: ts.System): string[] {
  return sys
    .readDirectory(root, SCRIPT_EXTENSIONS, ['**/node_modules', '**/dist', '**/build/static', '**/.*'])
    .filter((path) => CONFIG_NAME.test(path.slice(path.lastIndexOf('/') + 1)) && !path.endsWith('.d.ts'));
}

/**
 * 번들러 설정과 그 설정이 상대 경로로 import하는 파일에서 MF 옵션을 모은다. 설정은 실행하지 않는다.
 * remoteAlias('@mf/{name}')를 주면 workspace의 모든 remote를 그 alias로도 연결한다.
 */
export function loadApps(root: string, entries: readonly string[], sys: ts.System, remoteAlias?: string): FederationApp[] {
  const apps = new Map<string, FederationApp>();
  const unnamed: FederationApp[] = [];
  for (const entry of entries) {
    const dir = appDir(entry, root, sys);
    const nuxt = /^nuxt\./i.test(basename(entry)) ? readNuxt(entry, dir, sys) : undefined;
    for (const config of [...collectConfigs(entry, sys), ...(nuxt?.configs ?? [])]) {
      const nameNode = property(config, 'name');
      const name = nameNode ? stringValue(nameNode) : nuxt && 'remote'; // Nuxt 모듈의 기본 이름
      const key = `${dir}\0${name}`;
      const known = name === undefined ? undefined : apps.get(key);
      const app: FederationApp = known ?? {
        name: name ?? basename(dir), nameGuessed: name === undefined, namePattern: nameNode && name === undefined ? namePattern(nameNode) : undefined, dir, root,
        entries: [], exposes: new Map(), remotes: new Map(), unreadable: [], unreadableRemotes: [], isHost: false,
      };
      if (!app.entries.includes(entry)) app.entries.push(entry);
      readConfig(config, app);
      nuxt?.apply(app);
      if (name === undefined) unnamed.push(app);
      else apps.set(key, app);
    }
  }
  // 이름을 읽지 못한 옵션은 같은 폴더에 앱이 하나뿐일 때 그 앱의 것으로 본다.
  for (const app of unnamed) {
    const siblings = [...apps.values()].filter((other) => other.dir === app.dir);
    const target = siblings.length === 1 ? siblings[0]! : apps.get(`${app.dir}\0`);
    if (!target) {
      apps.set(`${app.dir}\0`, app);
      continue;
    }
    for (const [key, path] of app.exposes) target.exposes.set(key, path);
    for (const [alias, name] of app.remotes) target.remotes.set(alias, name);
    target.namePattern ??= app.namePattern;
    target.nuxtRemotes ??= app.nuxtRemotes;
    target.unreadable.push(...app.unreadable);
    target.unreadableRemotes.push(...app.unreadableRemotes);
    target.isHost ||= app.isHost;
  }
  const found = [...apps.values()];
  const remotes = found.filter((app) => app.exposes.size);
  for (const app of found) {
    app.unreadable = [...new Set(app.unreadable)];
    app.unreadableRemotes = remoteAlias ? [] : [...new Set(app.unreadableRemotes)];
    if (!remoteAlias || !app.isHost) continue;
    for (const { name } of remotes) app.remotes.set(remoteAlias.replace('{name}', name), name);
  }
  return found;
}

/** 이 이름으로 만들어지는 remote. 이름이 같은 것이 먼저이고, 여러 형태에 맞으면 추측하지 않는다. */
export function remoteNamed(name: string, apps: readonly FederationApp[]): FederationApp | undefined {
  const remotes = apps.filter((app) => app.exposes.size);
  const exact = remotes.find((app) => app.name === name);
  const similar = exact ? [] : remotes.filter((app) => app.namePattern?.test(name));
  return exact ?? (similar.length === 1 ? similar[0] : undefined);
}

/** host가 쓰지만 workspace에 없는 remote */
export function externalRemotes(apps: readonly FederationApp[], root: string): FederationApp[] {
  const known = new Set(apps.filter((app) => app.exposes.size).map(({ name }) => name));
  const names = new Set(apps.flatMap((app) => [...app.remotes.values()]).filter((name) => !known.has(name)));
  return [...names].map((name) => ({
    name, nameGuessed: false, dir: `external:${name}`, root,
    entries: [], exposes: new Map(), remotes: new Map(), unreadable: [], unreadableRemotes: [], isHost: false, isExternal: true,
  }));
}

const LIBRARIES: Record<string, string> = {
  react: 'React', preact: 'Preact', vue: 'Vue', svelte: 'Svelte', 'solid-js': 'Solid', '@angular/core': 'Angular', lit: 'Lit', 'ember-source': 'Ember', alpinejs: 'Alpine.js',
};
/** [이름, 설정 파일 이름, 패키지]. 다른 도구를 감싸는 것이 앞에 온다. */
const TOOLS: [string, RegExp, string][] = [
  ['Next.js', /^next\./i, 'next'],
  ['Nuxt', /^nuxt\./i, 'nuxt'],
  ['Modern.js', /^modern\./i, '@modern-js/app-tools'],
  ['Astro', /^astro\./i, 'astro'],
  ['Rsbuild', /^rsbuild\./i, '@rsbuild/core'],
  ['Vite', /^vite\./i, 'vite'],
  ['Rspack', /rspack/i, '@rspack/core'],
  ['Webpack', /webpack/i, 'webpack'],
];

/** 앱이 쓰는 UI 라이브러리와 빌드 도구. 예: ['React 19', 'Vite'] */
export function stackOf(app: FederationApp, sys: ts.System): string[] {
  if (app.isExternal) return [];
  const own = readPackage(join(app.dir, 'package.json'), sys);
  // 직접 쓰는 것이 없을 때만 개발용 의존성을 본다.
  let libraries = [own.dependencies, { ...own.peerDependencies, ...own.devDependencies }].map(librariesIn).find((found) => found.length) ?? [];
  // 의존성을 저장소 루트에 모아 두면 어느 앱의 것인지 알 수 없으므로 하나뿐일 때만 쓴다.
  for (let dir = app.dir; !libraries.length && dir !== app.root && dir !== dirname(dir); ) {
    dir = dirname(dir);
    const shared = readPackage(join(dir, 'package.json'), sys);
    libraries = librariesIn({ ...shared.devDependencies, ...shared.dependencies });
    if (libraries.length > 1) libraries = [];
  }
  const files = app.entries.map((entry) => basename(entry));
  const installed = { ...own.devDependencies, ...own.dependencies };
  const tool = TOOLS.find(([, pattern]) => files.some((file) => pattern.test(file))) ?? TOOLS.find(([, , name]) => name in installed);
  return [
    ...libraries.map(([name, range]) => [LIBRARIES[name], majorVersion(name, range, app.dir, sys)].filter(Boolean).join(' ')),
    ...(tool ? [tool[0]] : []),
  ];
}

const librariesIn = (dependencies: Record<string, string> = {}) => Object.entries(dependencies).filter(([name]) => Object.hasOwn(LIBRARIES, name));

/** 설치된 버전을 먼저 본다. package.json에는 'catalog:'처럼 버전이 없을 수 있다. */
function majorVersion(name: string, range: string, from: string, sys: ts.System): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const { version } = readPackage(join(dir, 'node_modules', name, 'package.json'), sys);
    if (version) return version.split('.')[0];
    if (dir === dirname(dir)) return /^(?:npm:.+@)?[\^~>=v ]*(\d+)/.exec(range)?.[1];
  }
}

function readPackage(path: string, sys: ts.System): { version?: string } & Partial<Record<'dependencies' | 'devDependencies' | 'peerDependencies', Record<string, string>>> {
  try {
    return JSON.parse(sys.readFile(path) ?? '{}');
  } catch {
    return {}; // 저장하는 중이면 다음 변경에서 다시 읽는다.
  }
}

/** 설정 파일에서 위로 올라가며 처음 만나는 패키지 폴더 */
function appDir(entry: string, root: string, sys: ts.System): string {
  const isPackage = (dir: string) => ['package.json', 'tsconfig.json'].some((file) => sys.fileExists(join(dir, file)));
  for (let dir = dirname(entry); dir.startsWith(root); dir = dirname(dir)) if (isPackage(dir)) return dir;
  return dirname(entry);
}

function collectConfigs(path: string, sys: ts.System, seen = new Set<string>()): ts.ObjectLiteralExpression[] {
  if (seen.has(path)) return [];
  seen.add(path);
  const text = sys.readFile(path);
  if (text === undefined) return [];
  const configs: ts.ObjectLiteralExpression[] = [];
  if (/\b(exposes|remotes)\b/.test(text)) {
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node) && (property(node, 'exposes') || property(node, 'remotes'))) configs.push(node);
      else ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  }
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
  for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
    if (!fileName.startsWith('.')) continue;
    const resolved = ts.resolveModuleName(fileName, path, options, sys).resolvedModule?.resolvedFileName;
    if (resolved && !resolved.endsWith('.d.ts')) configs.push(...collectConfigs(resolved, sys, seen));
  }
  return configs;
}

function readConfig(config: ts.ObjectLiteralExpression, app: FederationApp) {
  readEntries(property(config, 'exposes'), app.unreadable, (key, value) => {
    app.exposes.set(key.replace(/^\.\/?/, ''), exposeTarget(value));
    return true;
  });
  const remotes = property(config, 'remotes');
  app.isHost ||= !!remotes;
  readEntries(remotes, app.unreadableRemotes, (alias, value) => {
    // 이름이 적혀 있지 않으면(URL만 있는 Vite 표기 등) alias를 이름으로 본다.
    app.remotes.set(alias, nestedString(value, 'name') ?? remoteName(value) ?? alias);
    return true;
  });
}

/** @module-federation/nuxt의 옵션. exposedDir의 컴포넌트는 설정에 적지 않아도 파일 이름으로 공개된다. */
function readNuxt(entry: string, dir: string, sys: ts.System): { configs: ts.ObjectLiteralExpression[]; apply(app: FederationApp): void } {
  const extensions = ['.vue', '.ts', '.tsx', '.js', '.jsx', '.mjs'];
  let options: ts.ObjectLiteralExpression | undefined;
  let srcDir: string | undefined;
  const visit = (node: ts.Node): void => {
    // 다른 모듈의 옵션에도 srcDir이 있으므로 defineNuxtConfig에 바로 적힌 것만 본다.
    const isTop = ts.isPropertyAssignment(node) && (ts.isCallExpression(node.parent.parent) || ts.isExportAssignment(node.parent.parent));
    if (isTop && node.name.getText() === 'srcDir') srcDir ??= stringValue(node.initializer);
    // moduleFederation: {…} 또는 modules: [['@module-federation/nuxt', {…}]]
    const isInline = ts.isArrayLiteralExpression(node) && node.elements[0] && stringValue(node.elements[0]) === '@module-federation/nuxt';
    const value = isInline ? node.elements[1] : ts.isPropertyAssignment(node) && node.name.getText() === 'moduleFederation' ? node.initializer : undefined;
    const object = value && unwrap(value);
    if (object && ts.isObjectLiteralExpression(object)) options ??= object;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(entry, sys.readFile(entry) ?? '', ts.ScriptTarget.Latest, true));
  // Nuxt 4는 app/이 소스 폴더다. router.options만 있으면 이전 구조로 본다.
  srcDir ??= sys.readDirectory(join(dir, 'app'), extensions).some((file) => !basename(file).startsWith('router.options')) ? 'app' : '';
  const fromAlias = (path: string) => {
    const [, alias, rest] = /^(~~?|@@?)(\/.*)$/.exec(path) ?? [];
    return alias ? join(alias.length > 1 ? dir : resolve(dir, srcDir!), rest!) : path;
  };
  const option = (name: string) => options && property(options, name);
  const config = option('config') && unwrap(option('config')!);
  const exposedDir = resolve(dir, fromAlias((option('exposedDir') && stringValue(option('exposedDir')!)) ?? '~/components/exposed'));
  return {
    configs: config && ts.isObjectLiteralExpression(config) ? [config] : [],
    apply(app) {
      for (const [key, path] of app.exposes) if (path) app.exposes.set(key, fromAlias(path));
      for (const file of sys.readDirectory(exposedDir, extensions)) {
        if (/^-|\.(d|stories|spec|test)\.\w+$/.test(basename(file))) continue;
        const name = basename(file).replace(/(\.(client|server|global|island))*\.\w+$/, '');
        const key = pascalCase(name.toLowerCase() === 'index' ? basename(dirname(file)) : name);
        if (!app.exposes.has(key)) app.exposes.set(key, file);
      }
      app.nuxtRemotes ??= new Map();
      for (const alias of app.remotes.keys()) if (!app.nuxtRemotes.has(alias)) app.nuxtRemotes.set(alias, []);
      readEntries(option('remoteComponents'), [], (alias, value) => {
        const list = unwrap(value);
        if (ts.isArrayLiteralExpression(list)) app.nuxtRemotes!.get(alias)?.push(...list.elements.flatMap((element) => stringValue(element)?.replace(/^\.\//, '') ?? []));
        return true;
      });
    },
  };
}

const pascalCase = (name: string) => name.split(/[^A-Za-z0-9]+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('');

/** './src/A', ['./src/a', './src/A'], { import: … }. 배열은 마지막 모듈이 공개된다. */
function exposeTarget(node: ts.Expression): string | undefined {
  const value = unwrap(node);
  if (ts.isArrayLiteralExpression(value)) return value.elements.length ? exposeTarget(value.elements.at(-1)!) : undefined;
  const nested = ts.isObjectLiteralExpression(value) ? property(value, 'import') : undefined;
  if (nested) return exposeTarget(nested);
  // path.resolve(__dirname, './src/A')
  if (ts.isCallExpression(value) && /^(path\.)?(resolve|join)$/.test(value.expression.getText())) {
    const [base, ...rest] = value.arguments;
    const parts = rest.map(stringValue);
    if (base?.getText() !== '__dirname' || parts.includes(undefined)) return undefined;
    return resolve(dirname(value.getSourceFile().fileName), ...(parts as string[]));
  }
  return stringValue(value);
}

function readEntries(
  node: ts.Expression | undefined,
  unreadable: string[],
  add: (key: string, value: ts.Expression) => boolean,
) {
  if (!node) return;
  const object = unwrap(node);
  if (ts.isArrayLiteralExpression(object)) {
    for (const element of object.elements) {
      if (ts.isStringLiteralLike(element)) add(element.text, element);
      else readEntries(element, unreadable, add);
    }
    return;
  }
  if (!ts.isObjectLiteralExpression(object)) {
    unreadable.push(node.getText());
    return;
  }
  for (const entry of object.properties) {
    if (ts.isSpreadAssignment(entry)) {
      readEntries(entry.expression, unreadable, add);
      continue;
    }
    const ok =
      ts.isPropertyAssignment(entry) &&
      (ts.isIdentifier(entry.name) || ts.isStringLiteralLike(entry.name)) &&
      add(entry.name.text, entry.initializer);
    if (!ok) unreadable.push(entry.getText());
  }
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const entry of object.properties) {
    if (ts.isPropertyAssignment(entry) && entry.name.getText().replace(/['"]/g, '') === name) return entry.initializer;
    if (ts.isShorthandPropertyAssignment(entry) && entry.name.text === name) return entry.name;
  }
  return undefined;
}

/** as/satisfies/괄호를 벗기고, 같은 파일의 const는 초기값으로 바꾼다. */
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return unwrap(node.expression);
  }
  if (ts.isIdentifier(node)) {
    for (const statement of node.getSourceFile().statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && name.text === node.text && initializer) return unwrap(initializer);
      }
    }
  }
  return node;
}

function stringValue(node: ts.Expression): string | undefined {
  const value = unwrap(node);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

/** `remoteApp${id}`와 id ? `remoteApp${id}` : 'remoteApp'을 정규식으로 바꾼다. 고정된 글자가 없으면 아무 이름에나 맞으므로 쓰지 않는다. */
function namePattern(node: ts.Expression): RegExp | undefined {
  const sources = (expression: ts.Expression): string[] => {
    const value = unwrap(expression);
    if (ts.isConditionalExpression(value)) return [...sources(value.whenTrue), ...sources(value.whenFalse)];
    const texts = ts.isStringLiteralLike(value) ? [value.text] : ts.isTemplateExpression(value) ? [value.head.text, ...value.templateSpans.map(({ literal }) => literal.text)] : [];
    return /\w/.test(texts.join('')) ? [texts.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')] : [];
  };
  const found = sources(node);
  return found.length ? new RegExp(`^(?:${found.join('|')})$`) : undefined;
}

function nestedString(node: ts.Expression, key: string): string | undefined {
  const value = unwrap(node);
  const nested = ts.isObjectLiteralExpression(value) ? property(value, key) : undefined;
  return nested && stringValue(nested);
}

/** 'cart@http://…', `cart@${url}/…`, { external: 'cart@…' }에서 cart를 꺼낸다. */
function remoteName(node: ts.Expression): string | undefined {
  const value = unwrap(node);
  const external = ts.isObjectLiteralExpression(value) ? property(value, 'external') : undefined;
  if (external) return remoteName(external);
  const text = ts.isTemplateExpression(value) ? value.head.text : stringValue(value);
  return text && /^(@?[^@]+)@/.exec(text)?.[1];
}
