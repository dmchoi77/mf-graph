import { basename, dirname, join, resolve } from 'node:path';
import ts from 'typescript';

export interface FederationApp {
  name: string;
  /** true if the name in the config could not be read and the folder name is used instead */
  nameGuessed: boolean;
  /** The pattern of possible names when the name is computed, as in `remoteApp${id}` */
  namePattern?: RegExp;
  dir: string;
  root: string;
  /** The bundler config file where this app was found */
  entries: string[];
  /** Expose key (without './') → path written in the config. undefined if the value could not be read statically. */
  exposes: Map<string, string | undefined>;
  /** Whether it exposes anything, now or at the base */
  isRemote: boolean;
  /** Alias used in imports → remote name */
  remotes: Map<string, string>;
  /** Entries of exposes that could not be read statically */
  unreadable: string[];
  /** Entries of remotes that could not be read statically */
  unreadableRemotes: string[];
  /** Whether the config has remotes */
  isHost: boolean;
  /** For a Nuxt app, remote alias in the config → exposes listed in remoteComponents */
  nuxtRemotes?: Map<string, string[]>;
  /** A remote that is only in the configs of hosts and was not found in the workspace. Without its source, only its uses are known. */
  isExternal?: boolean;
}

const SCRIPT_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const CONFIG_NAME = /^(.*(webpack|rspack).*|(rsbuild|vite|next|nuxt|modern|astro|module-?federation)\.config.*)\.[cm]?[jt]s$/i;

/** Files that can completely change the set of apps or how types are resolved */
export function isConfigFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return CONFIG_NAME.test(name) || /^(package|tsconfig.*)\.json$/.test(name);
}

export function findEntries(root: string, sys: ts.System): string[] {
  return sys
    .readDirectory(root, SCRIPT_EXTENSIONS, ['**/node_modules', '**/dist', '**/build/static', '**/.*'])
    .filter((path) => CONFIG_NAME.test(path.slice(path.lastIndexOf('/') + 1)) && !path.endsWith('.d.ts'));
}

/** Whether findEntries would have returned this file if it still existed */
export function wasEntry(root: string, path: string): boolean {
  const inner = path.slice(root.length);
  return path.startsWith(`${root}/`) && !/\/(node_modules|dist|build\/static)\/|\/\./.test(inner) && CONFIG_NAME.test(inner.slice(inner.lastIndexOf('/') + 1));
}

/**
 * Collects the MF options from bundler configs and the files they import by relative path. The configs are not executed.
 * With remoteAlias ('@remote/{name}'), every remote in the workspace is also linked by that alias.
 * With before, the apps at the base, a remote whose exposes were all removed is still a remote.
 */
export function loadApps(root: string, entries: readonly string[], sys: ts.System, remoteAlias?: string, before: readonly FederationApp[] = []): FederationApp[] {
  const apps = new Map<string, FederationApp>();
  const unnamed: FederationApp[] = [];
  for (const entry of entries) {
    const dir = appDir(entry, root, sys);
    const nuxt = /^nuxt\./i.test(basename(entry)) ? readNuxt(entry, dir, sys) : undefined;
    const names = before.filter((app) => app.isRemote && app.dir === dir).map(({ name }) => name);
    for (const config of [...collectConfigs(entry, sys, names), ...(nuxt?.configs ?? [])]) {
      const nameNode = property(config, 'name');
      const name = nameNode ? stringValue(nameNode) : nuxt && 'remote'; // The default name of the Nuxt module
      const key = `${dir}\0${name}`;
      const known = name === undefined ? undefined : apps.get(key);
      const app: FederationApp = known ?? {
        name: name ?? basename(dir), nameGuessed: name === undefined, namePattern: nameNode && name === undefined ? namePattern(nameNode) : undefined, dir, root,
        entries: [], exposes: new Map(), isRemote: false, remotes: new Map(), unreadable: [], unreadableRemotes: [], isHost: false,
      };
      if (!app.entries.includes(entry)) app.entries.push(entry);
      readConfig(config, app);
      nuxt?.apply(app);
      if (name === undefined) unnamed.push(app);
      else apps.set(key, app);
    }
  }
  // Options whose name could not be read belong to the app in the same folder if there is only one.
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
  for (const app of found) app.isRemote = app.exposes.size > 0 || before.some((other) => other.isRemote && other.name === app.name && other.dir === app.dir);
  const remotes = found.filter((app) => app.isRemote);
  for (const app of found) {
    app.unreadable = [...new Set(app.unreadable)];
    app.unreadableRemotes = remoteAlias ? [] : [...new Set(app.unreadableRemotes)];
    if (!remoteAlias || !app.isHost) continue;
    for (const { name } of remotes) app.remotes.set(remoteAlias.replace('{name}', name), name);
  }
  return found;
}

/** The remote that this name can be computed from. An exact name comes first; if several patterns match, do not guess. */
export function remoteNamed(name: string, apps: readonly FederationApp[]): FederationApp | undefined {
  const remotes = apps.filter((app) => app.isRemote);
  const exact = remotes.find((app) => app.name === name);
  const similar = exact ? [] : remotes.filter((app) => app.namePattern?.test(name));
  return exact ?? (similar.length === 1 ? similar[0] : undefined);
}

/** Remotes that hosts use but the workspace does not have */
export function externalRemotes(apps: readonly FederationApp[], root: string): FederationApp[] {
  const known = new Set(apps.filter((app) => app.isRemote).map(({ name }) => name));
  const names = new Set(apps.flatMap((app) => [...app.remotes.values()]).filter((name) => !known.has(name)));
  return [...names].map((name) => ({
    name, nameGuessed: false, dir: `external:${name}`, root,
    entries: [], exposes: new Map(), isRemote: false, remotes: new Map(), unreadable: [], unreadableRemotes: [], isHost: false, isExternal: true,
  }));
}

/**
 * Hosts that register their remotes at runtime, so their config has neither remotes nor exposes.
 * They take no part in the check and are kept out of apps, where they could hide another app in the same folder.
 */
export function runtimeHosts(apps: readonly FederationApp[], entries: readonly string[], root: string, sys: ts.System): FederationApp[] {
  const hosts = new Map<string, FederationApp>();
  for (const entry of entries) {
    const dir = appDir(entry, root, sys);
    if (hosts.has(dir) || apps.some((app) => app.dir === dir) || !/federation/i.test(sys.readFile(entry) ?? '')) continue;
    hosts.set(dir, {
      name: basename(dir), nameGuessed: true, dir, root,
      entries: [entry], exposes: new Map(), isRemote: false, remotes: new Map(), unreadable: [], unreadableRemotes: [], isHost: false,
    });
  }
  return [...hosts.values()];
}

const LIBRARIES: Record<string, string> = {
  react: 'React', preact: 'Preact', vue: 'Vue', svelte: 'Svelte', 'solid-js': 'Solid', '@angular/core': 'Angular', lit: 'Lit', 'ember-source': 'Ember', alpinejs: 'Alpine.js',
};
/** [name, config file name, package]. Tools that wrap other tools come first. */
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

/** The UI library and build tool of an app, e.g. ['React 19', 'Vite'] */
export function stackOf(app: FederationApp, sys: ts.System): string[] {
  if (app.isExternal) return [];
  const own = readPackage(join(app.dir, 'package.json'), sys);
  // Look at development dependencies only when there is no direct one.
  let libraries = [own.dependencies, { ...own.peerDependencies, ...own.devDependencies }].map(librariesIn).find((found) => found.length) ?? [];
  // When dependencies are kept at the repository root, there is no telling which app they belong to, so use them only if there is just one.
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

/** Looks at the installed version first. package.json may not have a version, as in 'catalog:'. */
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
    return {}; // The file is being saved, so it is read again on the next change.
  }
}

/** The first package folder found going up from the config file */
function appDir(entry: string, root: string, sys: ts.System): string {
  const isPackage = (dir: string) => ['package.json', 'tsconfig.json'].some((file) => sys.fileExists(join(dir, file)));
  for (let dir = dirname(entry); dir.startsWith(root); dir = dirname(dir)) if (isPackage(dir)) return dir;
  return dirname(entry);
}

/** Objects with exposes or remotes. An object with neither also counts if it still has one of names, unless a spread may hide them. */
function collectConfigs(path: string, sys: ts.System, names: readonly string[], seen = new Set<string>()): ts.ObjectLiteralExpression[] {
  if (seen.has(path)) return [];
  seen.add(path);
  const text = sys.readFile(path);
  if (text === undefined) return [];
  const configs: ts.ObjectLiteralExpression[] = [];
  if (/\b(exposes|remotes)\b/.test(text) || names.some((name) => text.includes(name))) {
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node) && (property(node, 'exposes') || property(node, 'remotes'))) return void configs.push(node);
      if (ts.isObjectLiteralExpression(node) && isEmptied(node, names)) configs.push(node);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  }
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true };
  for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
    if (!fileName.startsWith('.')) continue;
    const resolved = ts.resolveModuleName(fileName, path, options, sys).resolvedModule?.resolvedFileName;
    if (resolved && !resolved.endsWith('.d.ts')) configs.push(...collectConfigs(resolved, sys, names, seen));
  }
  return configs;
}

function isEmptied(node: ts.ObjectLiteralExpression, names: readonly string[]): boolean {
  const name = names.length ? property(node, 'name') : undefined;
  // Nested objects such as output.library or a list of apps can have the same name.
  const isNested = ts.isPropertyAssignment(node.parent) || ts.isArrayLiteralExpression(node.parent);
  return !!name && names.includes(stringValue(name) ?? '') && !isNested && !node.properties.some(ts.isSpreadAssignment);
}

function readConfig(config: ts.ObjectLiteralExpression, app: FederationApp) {
  readEntries(property(config, 'exposes'), app.unreadable, (key, value) => {
    app.exposes.set(key.replace(/^\.\/?/, ''), exposeTarget(value));
    return true;
  });
  const remotes = property(config, 'remotes');
  app.isHost ||= !!remotes;
  readEntries(remotes, app.unreadableRemotes, (alias, value) => {
    // If there is no name, as with URL-only remotes in Vite, treat the alias as the name.
    app.remotes.set(alias, nestedString(value, 'name') ?? remoteName(value) ?? alias);
    return true;
  });
}

/** Options of @module-federation/nuxt. Components in exposedDir are exposed by file name without being listed in the config. */
function readNuxt(entry: string, dir: string, sys: ts.System): { configs: ts.ObjectLiteralExpression[]; apply(app: FederationApp): void } {
  const extensions = ['.vue', '.ts', '.tsx', '.js', '.jsx', '.mjs'];
  let options: ts.ObjectLiteralExpression | undefined;
  let srcDir: string | undefined;
  const visit = (node: ts.Node): void => {
    // Options of other modules can have a srcDir too, so only look at what is written directly in defineNuxtConfig.
    const isTop = ts.isPropertyAssignment(node) && (ts.isCallExpression(node.parent.parent) || ts.isExportAssignment(node.parent.parent));
    if (isTop && node.name.getText() === 'srcDir') srcDir ??= stringValue(node.initializer);
    // moduleFederation: {…} or modules: [['@module-federation/nuxt', {…}]]
    const isInline = ts.isArrayLiteralExpression(node) && node.elements[0] && stringValue(node.elements[0]) === '@module-federation/nuxt';
    const value = isInline ? node.elements[1] : ts.isPropertyAssignment(node) && node.name.getText() === 'moduleFederation' ? node.initializer : undefined;
    const object = value && unwrap(value);
    if (object && ts.isObjectLiteralExpression(object)) options ??= object;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(entry, sys.readFile(entry) ?? '', ts.ScriptTarget.Latest, true));
  // In Nuxt 4, app/ is the source folder. If it only has router.options, assume the older structure.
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

/** './src/A', ['./src/a', './src/A'], { import: … }. For an array, the last module is exposed. */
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

/** Unwraps as/satisfies/parentheses and replaces a const of the same file with its initial value. */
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

/** Turns `remoteApp${id}` and id ? `remoteApp${id}` : 'remoteApp' into a regular expression. Without any fixed characters it would match every name, so it is not used. */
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

/** Extracts cart from 'cart@http://…', `cart@${url}/…` and { external: 'cart@…' }. */
function remoteName(node: ts.Expression): string | undefined {
  const value = unwrap(node);
  const external = ts.isObjectLiteralExpression(value) ? property(value, 'external') : undefined;
  if (external) return remoteName(external);
  const text = ts.isTemplateExpression(value) ? value.head.text : stringValue(value);
  return text && /^(@?[^@]+)@/.exec(text)?.[1];
}
