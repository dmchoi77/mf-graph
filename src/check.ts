import { getHeapStatistics } from 'node:v8';
import ts from 'typescript';
import {
  configOf, createHost, declarationOptions, emitDeclaration, exposeKey, exposeText, findPackage, importsOf, openRemote, readTsConfigs, removeAmbientRemotes, resolvedTo,
  resolveExpose, reuseProgram, sameContract, VIRTUAL_SUFFIX, type Contract, type LinkedApp, type ProgramSlot, type RemoteState, type SourceCache, type TypeChange, typeChanges,
} from './contract.ts';
import { externalRemotes, findEntries, loadApps, remoteNamed, runtimeHosts, wasEntry, type FederationApp } from './federation.ts';
import { moveFolders, overlaySystem, sourcePath, type FileSystem, type Overlay } from './files.ts';

export interface Location {
  file: string;
  line: number;
  column: number;
}
export interface Usage extends Location {
  expose: string;
  /**
   * When false, the use cannot be checked: it is typed any/unknown, or the types of the expose could not be generated.
   * undefined if type checking was skipped.
   */
  checked?: boolean;
}
/** Why something broke. For other, name is the TypeScript message as is. */
export interface Cause {
  kind: 'property' | 'required' | 'export' | 'expose' | 'other';
  name: string;
}
export interface Breakage extends Location {
  message: string;
  cause: Cause;
}
export interface HostReport {
  name: string;
  dir: string;
  usages: Usage[];
  breakages: Breakage[];
}
export interface Report {
  remote: string;
  dir: string;
  /** source is the actual file; changed tells whether the public types differ from the base */
  exposes: { key: string; source: string; changed: boolean }[];
  /** How the public types of the changed exposes differ from the base */
  changes?: TypeChange[];
  hosts: HostReport[];
  /** Folders of the other remotes used here that changed, when the public types of this remote were not edited directly */
  causedBy?: string[];
  /** What was left out of the check, and why */
  warnings: string[];
  /** The warnings that mean issues may have been missed */
  unchecked?: string[];
}
export interface CheckOptions {
  current?: Overlay;
  /** Apps that were already found. If omitted, the workspace is searched. */
  apps?: FederationApp[];
  /** Skip type-checking the hosts when the public types of the remote are the same as at the base. */
  skipUnchanged?: boolean;
}
export interface CheckerSettings {
  /** How hosts import remotes, e.g. '@remote/{name}'. If omitted, it is inferred from the imports in the hosts. */
  remoteAlias?: string;
  /** customConditions to add to the tsconfig. If omitted, they are inferred from the exports of workspace packages. */
  customConditions?: readonly string[];
}

/** Above this heap usage, drop the previous results of other remotes. A large remote alone takes more than half of the heap. */
const MEMORY_LIMIT = getHeapStatistics().heap_size_limit / 4;

interface HostContracts {
  /** undefined if the whole remote is gone, so that only removed is known */
  contract?: Contract;
  /** undefined if the public types are the same as at the base */
  baseContract?: Contract;
  /** Exposes whose public types changed */
  changed: Set<string>;
  /** Exposes that existed at the base but are gone */
  removed: Set<string>;
}
/** Host sources that share one tsconfig */
interface HostScan {
  config: ts.ParsedCommandLine;
  /** Source file → module names used in imports and loadRemote */
  specifiers: Map<string, string[]>;
  /** Template tags that Nuxt may turn into remote components */
  tags: Tag[];
  /** Calls of loadRemote whose remote is unknown because the name is not a string literal */
  computedLoads: Location[];
  /** Files that are always part of the program because they may declare global types */
  globals: string[];
}
interface Tag extends Location {
  name: string;
}
interface ScannedFile {
  stamp: string;
  specifiers: string[];
  tags: Tag[];
  computedLoads: Location[];
  isGlobal: boolean;
}
interface HostState {
  cache: SourceCache;
  /** Files checked additionally because they re-export changed types. They stay in the program so that the next check can reuse it. */
  extraRoots: Set<string>;
  current: ProgramSlot;
  base: ProgramSlot;
}

export function checkRemote(root: string, remote: string, base: Overlay, current?: Overlay, settings?: CheckerSettings): Report {
  return new Checker(root, settings).check(remote, base, { current });
}

/** A checker that reuses the results of previous checks. */
export class Checker {
  readonly root: string;
  readonly settings: CheckerSettings;
  #entries: string[] | undefined;
  #generation = 0;
  #configs = new Map<string, ts.ParsedCommandLine[]>();
  #remoteStates = new Map<string, RemoteState>();
  /** Remote folder → host config → state */
  #hostStates = new Map<string, Map<string, HostState>>();
  #scannedFiles = new Map<string, ScannedFile>();
  /** Scans each host only once when several remotes are checked with the same apps. */
  #scans = new WeakMap<FederationApp, HostScan[]>();
  #sources = new Map<string, Set<string>>();

  constructor(root: string, settings: CheckerSettings = {}) {
    this.root = root;
    this.settings = settings;
  }

  /** Use sameFiles only when no file was added or removed and the bundler and TypeScript configs are unchanged. */
  apps(current: Overlay = new Map(), sameFiles = false, base: Overlay = new Map()): FederationApp[] {
    const sys = overlaySystem(current);
    if (!this.#entries || !sameFiles) {
      this.#entries = findEntries(this.root, sys);
      this.#generation++;
      this.#configs.clear();
    }
    const before = base.size || current.size ? loadApps(this.root, this.#entries, overlaySystem(base)) : [];
    const apps = loadApps(this.root, this.#entries, sys, this.settings.remoteAlias, before);
    for (const app of apps) {
      const others = apps.filter((other) => other !== app);
      for (const [alias, name] of app.remotes) app.remotes.set(alias, remoteNamed(name, others)?.name ?? name);
    }
    for (const app of apps) if (app.isHost && !this.settings.remoteAlias) this.#inferRemotes(app, apps, sys);
    return [...apps, ...externalRemotes(apps, this.root)];
  }

  /** Finds import patterns in the host that differ from its config. A specifier that contains a remote name and is not an actual file or package is a remote. */
  #inferRemotes(app: FederationApp, apps: readonly FederationApp[], sys: FileSystem) {
    const others = apps.filter((other) => other !== app);
    // Computed names are easy to confuse with similar paths, so look for them only in hosts whose config could not be fully read.
    const isPartial = app.unreadableRemotes.length > 0;
    const names = new Map<string, string | undefined>();
    const nameOf = (part: string) => {
      if (!names.has(part)) {
        const name = remoteNamed(part, others)?.name;
        names.set(part, isPartial || name === part ? name : undefined);
      }
      return names.get(part);
    };
    const found = new Map<string, string>();
    const local = new Set<string>();
    for (const { config, specifiers } of attempt(() => this.#scanHost(app, sys)) ?? []) {
      for (const [file, list] of specifiers) {
        for (const specifier of list) {
          const parts = specifier.split('/');
          const index = parts.findIndex((part) => nameOf(part) !== undefined);
          if (index < 0 || specifier.startsWith('.')) continue;
          const alias = parts.slice(0, index + 1).join('/');
          if (app.remotes.has(alias) || local.has(alias)) continue;
          const name = nameOf(parts[index]!)!;
          found.set(alias, name);
          const target = ts.resolveModuleName(specifier, file, config.options, sys).resolvedModule;
          const installed = target ? undefined : findPackage(alias, app, sys);
          // Workspaces also install the remote itself as a package. Downloaded remote types (@mf-types) resolve to .d.ts.
          const isLocal = target
            ? target.isExternalLibraryImport || !/\.d\.[cm]?ts$/.test(target.resolvedFileName)
            : installed && !others.some((other) => other.name === name && other.dir === sys.realpath!(installed));
          if (isLocal) local.add(alias);
        }
      }
    }
    for (const alias of local) found.delete(alias);
    for (const [alias, name] of found) app.remotes.set(alias, name);
    if (found.size) app.unreadableRemotes = [];
  }

  /** Hosts outside apps that have calls to list. Call this after apps. */
  runtimeHosts(apps: readonly FederationApp[]): FederationApp[] {
    return runtimeHosts(apps, this.#entries ?? [], this.root, ts.sys).filter((host) => this.computedLoads(host).length);
  }

  /** Calls of loadRemote whose remote is unknown because the name is not a string literal */
  computedLoads(app: FederationApp): Location[] {
    return (attempt(() => this.#scanHost(app, overlaySystem(new Map()))) ?? []).flatMap((scan) => scan.computedLoads);
  }

  #configsOf(app: FederationApp, sys: ts.System): ts.ParsedCommandLine[] {
    return getOrCreate(this.#configs, app.dir, () => readTsConfigs(app, sys, this.settings.customConditions));
  }

  #linkedApps(nested: ReturnType<typeof nestedRemotes>, sys: ts.System): LinkedApp[] {
    return [...nested].map(([app, remotes]) => ({ app, remotes, options: attempt(() => configOf(app, this.#configsOf(app, sys), sys).options) }));
  }

  /** Files that made up the remote in the last check */
  sourcesOf(remoteDir: string): ReadonlySet<string> | undefined {
    return this.#sources.get(remoteDir);
  }

  /** Finds host code that was fine with the remote at the base but breaks with the remote as it is now. remote is a name or a folder. */
  check(remoteId: string, base: Overlay, { current = new Map(), apps = this.apps(current, false, base), skipUnchanged = false }: CheckOptions = {}): Report {
    let baseSys = overlaySystem(base);
    const sys = overlaySystem(current);
    const remote = apps.find((app) => app.dir === remoteId) ?? apps.find((app) => app.name === remoteId);
    if (!remote) throw new Error(`Remote '${remoteId}' was not found. Apps found: ${apps.map((app) => app.name).join(', ')}`);
    const hosts = hostsOf(remote, apps);

    const warnings: string[] = [];
    const unchecked: string[] = [];
    const addUnchecked = (reason: string) => [warnings, unchecked].forEach((list) => list.push(reason));
    for (const app of [remote, ...hosts.map(({ app }) => app)]) {
      if (app.nameGuessed) warnings.push(`${app.name}: could not read name in the config, using the folder name`);
      for (const text of [...app.unreadable, ...app.unreadableRemotes]) warnings.push(`${app.name}: could not read the config statically: ${text}`);
    }
    const exposes = (isChanged: (key: string) => boolean) =>
      [...remote.exposes.keys()].flatMap((key) => {
        const source = resolveExpose(remote, key, sys);
        return source ? [{ key, source, changed: isChanged(key) }] : [];
      });
    const checkHosts = (contracts?: HostContracts) =>
      hosts.flatMap(({ app, aliases }) => {
        try {
          const report = this.#checkHost(app, aliases, remote, sys, addUnchecked, contracts);
          return report.usages.length ? [report] : [];
        } catch (error) {
          addUnchecked(`${app.name}: ${(error as Error).message}`);
          return [];
        }
      });
    const report = { remote: remote.name, dir: remote.dir, warnings, unchecked };
    const edited = [...new Set([...base.keys(), ...current.keys()])];
    if (remote.isExternal && edited.length) {
      const removed = this.#goneExposes(remote, apps, edited, baseSys, sys, addUnchecked);
      return { ...report, exposes: [], hosts: checkHosts({ changed: new Set(), removed }) };
    }
    if (remote.isExternal || (skipUnchanged && !edited.length)) return { ...report, exposes: exposes(() => false), hosts: checkHosts() };

    if (process.memoryUsage().heapUsed > MEMORY_LIMIT) {
      for (const dir of this.#remoteStates.keys()) if (dir !== remote.dir) this.#remoteStates.delete(dir);
      for (const dir of this.#hostStates.keys()) if (dir !== remote.dir) this.#hostStates.delete(dir);
    }
    const state = getOrCreate(this.#remoteStates, remote.dir, (): RemoteState => ({ cache: new Map(), current: {}, base: {} }));
    const nested = nestedRemotes(remote, apps);
    const linked = nested.size > 1 ? this.#linkedApps(nested, sys) : [];
    const program = openRemote(remote, this.#configsOf(remote, sys), sys, state, state.current, this.#generation, linked);
    this.#sources.set(remote.dir, program.sources);
    const moved = this.#movedFolders([...nested.keys()], apps, edited, baseSys, sys);
    if (moved.size) baseSys = overlaySystem(moveFolders(base, moved));
    const baseApps = loadApps(this.root, [...new Set([...nested.keys()].flatMap((app) => app.entries))], baseSys);
    const atBase = (app: FederationApp) => baseApps.find((other) => other.name === app.name && other.dir === app.dir);
    const baseRemote = atBase(remote);
    const baseProgram = baseRemote && attempt(() => {
      const configChanged = [...base.keys()].some((file) => /\/tsconfig[^/]*\.json$/.test(file));
      const configs = configChanged ? readTsConfigs(baseRemote, baseSys, this.settings.customConditions) : this.#configsOf(remote, sys);
      const baseLinked = linked.map(({ app, remotes, options }): LinkedApp => ({
        app, options, remotes: new Map([...remotes].map(([alias, target]) => [alias, { ...target, exposes: atBase(target)?.exposes ?? new Map() }])),
      }));
      return openRemote(baseRemote, configs, baseSys, state, state.base, this.#generation, baseLinked);
    });
    const reached = edited.filter((file) => program.sources.has(file) || baseProgram?.sources.has(file));
    const ownerOf = (file: string) => [...nested.keys()].filter(({ dir }) => file.startsWith(`${dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
    const owners = new Set<FederationApp | undefined>(reached.map(ownerOf));
    const outside = owners.has(undefined);
    const contract = program.contract(outside);
    const baseContract = baseProgram?.contract(outside);
    for (const key of contract.untyped) warnings.push(`${remote.name}/${key}: not checked because its types could not be generated`);

    const removed = baseRemote ? removedExposes(baseRemote, baseSys, remote, sys) : new Set<string>();
    const isChanged = baseContract && !sameContract(baseContract, contract)
      ? (key: string) => exposeText(baseContract, key) !== exposeText(contract, key)
      : () => false;
    const changed = new Set([...contract.entries.keys()].filter(isChanged));
    const nothingToCheck = !changed.size && !removed.size;
    // Even if files of this remote were edited, the cause is another remote used here when their public types stayed the same.
    const isOwn = removed.size > 0 || outside || reached.some((file) => ownerOf(file) === remote && baseContract?.files.get(file + VIRTUAL_SUFFIX) !== contract.files.get(file + VIRTUAL_SUFFIX));
    const causedBy = changed.size && !isOwn ? [...owners].flatMap((app) => (app && app !== remote ? [app.dir] : [])) : [];
    return {
      ...report,
      ...(causedBy.length ? { causedBy } : {}),
      exposes: exposes((key) => changed.has(key)),
      ...(baseContract && changed.size ? { changes: typeChanges(baseContract, contract, changed, sys) } : {}),
      hosts: checkHosts(skipUnchanged && nothingToCheck ? undefined : { contract, baseContract: changed.size ? baseContract : undefined, changed, removed }),
    };
  }

  /** All apps at the base, including those whose config has since been deleted */
  #appsBefore(edited: readonly string[], baseSys: FileSystem): FederationApp[] {
    return loadApps(this.root, [...new Set([...(this.#entries ?? []), ...edited.filter((file) => wasEntry(this.root, file))])], baseSys);
  }

  /** Folder at the base → folder now. A remote counts as moved only if it is the only one with its name, then and now, and its old config is gone. */
  #movedFolders(remotes: readonly FederationApp[], apps: readonly FederationApp[], edited: readonly string[], baseSys: FileSystem, sys: FileSystem): Map<string, string> {
    const moved = new Map<string, string>();
    if (!edited.some((file) => wasEntry(this.root, file) && !sys.fileExists(file))) return moved;
    const before = this.#appsBefore(edited, baseSys);
    for (const { name, dir } of remotes) {
      const [old, ...others] = before.filter((app) => app.isRemote && app.name === name);
      const isUnique = !others.length && apps.filter((app) => app.isRemote && app.name === name).length === 1;
      if (old && isUnique && old.dir !== dir && !old.entries.some((file) => sys.fileExists(file))) moved.set(old.dir, dir);
    }
    return moved;
  }

  /** The exposes of a remote that was in the workspace at the base but was renamed or deleted since */
  #goneExposes(remote: FederationApp, apps: readonly FederationApp[], edited: readonly string[], baseSys: FileSystem, sys: FileSystem, addUnchecked: (reason: string) => void): Set<string> {
    const before = remoteNamed(remote.name, this.#appsBefore(edited, baseSys));
    if (!before) return new Set();
    // If its folder still has a config that cannot be read, the remote may still be there.
    const here = apps.filter((app) => app.dir === before.dir);
    const isUnclear = here.length ? here.some((app) => app.nameGuessed || app.unreadable.length) : this.#entries?.some((file) => file.startsWith(`${before.dir}/`));
    if (!isUnclear) return removedExposes(before, baseSys, remote, sys);
    addUnchecked(`${remote.name}: could not tell whether it was removed, because its config could not be read`);
    return new Set();
  }

  /** Without contracts, only finds uses and does no type checking. */
  #checkHost(
    app: FederationApp,
    aliases: string[],
    remote: FederationApp,
    sys: FileSystem,
    addUnchecked: (reason: string) => void,
    contracts: HostContracts | undefined,
  ): HostReport {
    const report: HostReport = { name: app.name, dir: app.dir, usages: [], breakages: [] };
    const missing = new Set<string>();
    for (const scan of this.#scanHost(app, sys)) {
      const names = [...aliases, remote.name];
      const mentioning = [...scan.specifiers].filter(([, list]) => list.some((name) => exposeKey(name, names) !== undefined)).map(([file]) => file);
      const parsed = mentioning.map((file) => ts.createSourceFile(file, sys.readFile(file)!, ts.ScriptTarget.Latest, true));
      const usages = findUsages(parsed, aliases, remote.name);
      const tags = findTags(scan, app, aliases, [...remote.exposes.keys(), ...(contracts?.removed ?? [])]);
      report.usages.push(...tags);
      for (const { expose, checked: _, ...location } of [...usages, ...tags]) {
        if (contracts?.removed.has(expose)) report.breakages.push({ ...location, message: `${remote.name} no longer exposes '${expose}'.`, cause: { kind: 'expose', name: expose || remote.name } });
      }
      if (!contracts?.contract || !usages.length) {
        report.usages.push(...usages);
        continue;
      }

      const { contract, baseContract, changed } = contracts;
      const states = getOrCreate(this.#hostStates, remote.dir, () => new Map<string, HostState>());
      const stateKey = JSON.stringify([app.dir, scan.config.options, aliases]);
      const state: HostState = getOrCreate(states, stateKey, (): HostState => ({ cache: new Map(), extraRoots: new Set(), current: {}, base: {} }));
      const usageFiles = [...new Set(usages.map((usage) => usage.file))];
      const roots = () => [...new Set([...usageFiles, ...scan.globals, ...[...state.extraRoots].filter((file) => scan.specifiers.has(file))])];
      const open = (slot: ProgramSlot, view: Contract) => updateProgram(slot, state, roots(), scan.config.options, aliases, view, sys, this.#generation);
      let view = open(state.current, contract);
      const sources = usageFiles.flatMap((file) => view.program.getSourceFile(file) ?? []);
      report.usages.push(...findUsages(sources, aliases, remote.name, { program: view.program, contract }));
      if (!baseContract) continue;

      // Start from the files that use a changed expose, and when a file re-exports the changed types, widen to the files that use it.
      const visited = new Set<string>();
      const affected = new Set<string>();
      let importers: Map<string, string[]> | undefined;
      let round = [...new Set(usages.filter(({ expose }) => changed.has(expose)).map(({ file }) => file))];
      while (round.length) {
        round.forEach((file) => visited.add(file));
        if (round.some((file) => !view.program.getSourceFile(file))) {
          round.forEach((file) => state.extraRoots.add(file));
          view = open(state.current, contract);
        }
        const baseView = open(state.base, baseContract);
        const next = new Set<string>();
        for (const file of round) {
          const source = view.program.getSourceFile(file);
          const baseSource = baseView.program.getSourceFile(file);
          if (!source || !baseSource) continue;
          const errors = typeErrors(view.program.getSemanticDiagnostics(source), aliases);
          const existing = new Set(errors.length ? typeErrors(baseView.program.getSemanticDiagnostics(baseSource), aliases).map(errorKey) : []);
          if (existing.size) {
            addUnchecked(`${app.name}: existing type errors (${existing.size}) may hide new breakages: ${sourcePath(file).slice(app.dir.length + 1)}`);
          }
          for (const error of errors) {
            const specifier = source.text.slice(error.start + 1, error.start + error.length - 1);
            if (error.code === 2307 && !specifier.startsWith('.')) missing.add(specifier);
            if (existing.has(errorKey(error))) continue;
            report.breakages.push({
              ...locate(source, error.start),
              message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
              cause: causeOf(error),
            });
          }

          const exported = emitDeclaration(view.program, source);
          const reexports = (specifier: string) => {
            if (exposeKey(specifier, aliases) !== undefined) return true;
            const target = view.resolve(specifier, file);
            return !!target && (contract.files.has(target) || affected.has(target));
          };
          if (exported !== undefined && !importsOf(exported).some(reexports) && exported === emitDeclaration(baseView.program, baseSource)) continue;
          affected.add(file);
          importers ??= importersOf(scan, view.resolve);
          for (const importer of importers.get(file) ?? []) if (!visited.has(importer)) next.add(importer);
        }
        round = [...next];
      }
    }
    if (missing.size) addUnchecked(`${app.name}: uses that go through modules that could not be found may be missed: ${[...missing].join(', ')}`);
    const real = <T extends Location>(place: T): T => ({ ...place, file: sourcePath(place.file) });
    return { ...report, usages: report.usages.map(real), breakages: report.breakages.map(real) };
  }

  #scanHost(app: FederationApp, sys: FileSystem): HostScan[] {
    const known = this.#scans.get(app);
    if (known) return known;
    const seen = new Set<string>();
    const scans = this.#configsOf(app, sys).map((config) => {
      const scan: HostScan = { config, specifiers: new Map(), tags: [], computedLoads: [], globals: [] };
      for (const file of config.fileNames) {
        if (file.endsWith('.d.ts')) {
          scan.globals.push(file);
          continue;
        }
        if (seen.has(file)) continue;
        seen.add(file);
        const { specifiers, tags, computedLoads, isGlobal } = this.#scanFile(file, sys);
        scan.specifiers.set(file, specifiers);
        scan.computedLoads.push(...computedLoads);
        if (app.nuxtRemotes) scan.tags.push(...tags);
        if (isGlobal) scan.globals.push(file);
      }
      return scan;
    });
    this.#scans.set(app, scans);
    return scans;
  }

  #scanFile(file: string, sys: FileSystem): ScannedFile {
    const stamp = sys.stamp(file) ?? '';
    const known = this.#scannedFiles.get(file);
    if (known?.stamp === stamp) return known;
    const text = sys.readFile(file) ?? '';
    const loaded = [...text.matchAll(/loadRemote\b[^'"`]*['"`]([^'"`]+)/g)].map((match) => match[1]!);
    const tags = file.endsWith('.vue.ts') ? remoteTags(file, sys.readFile(sourcePath(file)) ?? '') : [];
    const imports = importsOf(text);
    // Without such an import, it is most likely a bundled file or another function with the same name.
    const computedLoads = /\bloadRemote\b/.test(text) && imports.some((name) => /federation/i.test(name)) ? findComputedLoads(file, text) : [];
    const scanned = { stamp, specifiers: [...imports, ...loaded], tags, computedLoads, isGlobal: /\bdeclare\s+(global|module)\b/.test(text) };
    this.#scannedFiles.set(file, scanned);
    return scanned;
  }
}

/** <RemoteButton>, <remote-button> and <LazyRemoteButton> in templates */
function remoteTags(file: string, text: string): Tag[] {
  const template = text.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, (part) => part.replace(/[^\r\n]/g, ' '));
  return [...template.matchAll(/<(?:lazy-?)?(remote[\w-]+)/gi)].map(({ index, 1: name }) => {
    const before = template.slice(0, index).split('\n');
    return { name: tagKey(name!), file, line: before.length, column: before.at(-1)!.length + 1 };
  });
}

const tagKey = (name: string) => name.replace(/[^a-z0-9]/gi, '').toLowerCase();

/** Nuxt registers <Remote{expose}> for a single remote and <Remote{alias}{expose}> for several. Props on the tags are not checked. */
function findTags(scan: HostScan, app: FederationApp, aliases: string[], exposes: string[]): Usage[] {
  const names = new Map<string, string>();
  for (const alias of aliases) {
    const listed = app.nuxtRemotes?.get(alias);
    for (const expose of listed ? [...listed, ...exposes] : []) {
      if (/^[a-z][\w-]*$/i.test(expose)) names.set(tagKey(`remote${app.nuxtRemotes!.size > 1 ? alias : ''}${expose}`), expose);
    }
  }
  return scan.tags.flatMap(({ name, ...location }) => (names.has(name) ? [{ ...location, expose: names.get(name)!, checked: false }] : []));
}

/** File → files of the same app that import it directly */
function importersOf(scan: HostScan, resolve: (specifier: string, file: string) => string | undefined): Map<string, string[]> {
  const importers = new Map<string, string[]>();
  for (const [file, specifiers] of scan.specifiers) {
    for (const specifier of specifiers) {
      const target = resolve(specifier, file);
      if (target) getOrCreate(importers, target, () => []).push(file);
    }
  }
  return importers;
}

/** Apps that use the remote, and their aliases for it. If several remotes share a name, the one in the closest folder is used. */
export function hostsOf(remote: FederationApp, apps: readonly FederationApp[]): { app: FederationApp; aliases: string[] }[] {
  const namesakes = apps.filter((app) => app.name === remote.name && app.isRemote);
  return apps.flatMap((app) => {
    const aliases = [...app.remotes].filter(([, name]) => name === remote.name).map(([alias]) => alias);
    if (!aliases.length || app === remote) return [];
    const nearest = Math.max(...namesakes.map((other) => sharedDepth(other.dir, app.dir)));
    return namesakes.length > 1 && sharedDepth(remote.dir, app.dir) < nearest ? [] : [{ app, aliases }];
  });
}

/** The remote itself and the remotes it uses, directly or through other remotes. The value maps the alias each app imports to the remote. */
export function nestedRemotes(remote: FederationApp, apps: readonly FederationApp[]): Map<FederationApp, Map<string, FederationApp>> {
  const found = new Map([[remote, new Map<string, FederationApp>()]]);
  for (const [host, remotes] of found) {
    const names = new Set(host.remotes.values());
    for (const target of apps) {
      if (!names.has(target.name) || !target.isRemote) continue;
      const { aliases } = hostsOf(target, apps).find(({ app }) => app === host) ?? { aliases: [] };
      for (const alias of aliases) remotes.set(alias, target);
      if (aliases.length && !found.has(target)) found.set(target, new Map());
    }
  }
  return found;
}

function sharedDepth(a: string, b: string): number {
  const [x, y] = [a.split('/'), b.split('/')];
  const different = x.findIndex((part, index) => part !== y[index]);
  return different < 0 ? x.length : different;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const value = map.get(key) ?? create();
  map.set(key, value);
  return value;
}

/** The tsconfig or the sources may not have existed at the base. */
function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

function removedExposes(before: FederationApp, beforeSys: ts.System, after: FederationApp, afterSys: ts.System) {
  const removed = new Set<string>();
  for (const key of before.exposes.keys()) {
    if (!resolveExpose(before, key, beforeSys)) continue;
    const gone = after.exposes.has(key)
      ? after.exposes.get(key) !== undefined && !resolveExpose(after, key, afterSys)
      : !after.unreadable.length;
    if (gone) removed.add(key);
  }
  return removed;
}

/** Creates the host program against the contract, reusing the previous program. */
function updateProgram(
  slot: ProgramSlot,
  state: HostState,
  roots: string[],
  configOptions: ts.CompilerOptions,
  aliases: string[],
  contract: Contract,
  sys: FileSystem,
  generation: number,
): { program: ts.Program; resolve(specifier: string, file: string): string | undefined } {
  const options = declarationOptions(configOptions);
  const view: FileSystem = {
    ...sys,
    fileExists: (path) => contract.files.has(path) || sys.fileExists(path),
    stamp: (path) => contract.files.get(path) ?? sys.stamp(path),
    readFile: (path) => {
      const text = contract.files.get(path) ?? sys.readFile(path);
      if (text === undefined || path.includes('/node_modules/')) return text;
      return path.endsWith('.d.ts') ? removeAmbientRemotes(path, text, (specifier) => exposeKey(specifier, aliases) !== undefined) : enableRemoteErrors(text, aliases);
    },
  };
  const host = createHost(options, view, state.cache);
  const moduleCache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
  const resolve = (specifier: string, file: string, mode?: ts.ResolutionMode, redirect?: ts.ResolvedProjectReference) => {
    const inContract = contract.resolve(specifier, file);
    if (inContract) return inContract;
    const key = exposeKey(specifier, aliases);
    if (key !== undefined) {
      const entry = contract.entries.get(key);
      return entry ? resolvedTo(entry) : { resolvedModule: undefined };
    }
    return ts.resolveModuleName(specifier, file, options, host, moduleCache, redirect, mode);
  };
  host.resolveModuleNameLiterals = (literals, file, redirect, opts, source) =>
    literals.map((literal) => resolve(literal.text, file, ts.getModeForUsageLocation(source, literal, opts), redirect));
  const key = JSON.stringify([generation, roots, [...contract.entries], [...contract.files.keys()]]);
  const program = reuseProgram(slot, key, roots, options, host, view);
  return { program, resolve: (specifier, file) => resolve(specifier, file).resolvedModule?.resolvedFileName };
}

/**
 * An @ts-ignore right above a remote import is often there for missing type files, but it also hides real mismatches.
 * Disable it without moving anything. Errors that already existed are filtered out by the comparison with the base.
 */
function enableRemoteErrors(text: string, aliases: string[]): string {
  if (!text.includes('@ts-')) return text;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!/@ts-(ignore|expect-error)/.test(line)) continue;
    const next = lines.slice(index + 1).find((candidate) => !/^\s*(\/\/.*)?$/.test(candidate)) ?? '';
    const isRemoteImport = [...next.matchAll(/['"`]([^'"`]+)['"`]/g)].some((match) => exposeKey(match[1]!, aliases) !== undefined);
    if (isRemoteImport) lines[index] = line.replace(/@ts-(ignore|expect-error)/g, '@ts_$1');
  }
  return lines.join('\n');
}

/** Type errors, except for remote modules that cannot be found: those are handled separately as removed. */
function typeErrors(diagnostics: readonly ts.Diagnostic[], aliases: string[]): ts.DiagnosticWithLocation[] {
  return diagnostics.filter((error): error is ts.DiagnosticWithLocation => {
    if (error.category !== ts.DiagnosticCategory.Error || !error.file || error.start === undefined) return false;
    const specifier = error.file.text.slice(error.start + 1, error.start + error.length! - 1);
    return error.code !== 2307 || exposeKey(specifier, aliases) === undefined;
  });
}

/** Finds the most understandable cause in a nested error, or else uses the most specific TypeScript message. */
function causeOf({ messageText, code }: ts.Diagnostic): Cause {
  const flatten = (chain: ts.DiagnosticMessageChain): ts.DiagnosticMessageChain[] => [chain, ...(chain.next ?? []).flatMap(flatten)];
  const chains = typeof messageText === 'string' ? [{ messageText, code }] : flatten(messageText);
  for (const { messageText: text, code } of chains) {
    const quoted = /'([^']+)'/.exec(text)?.[1];
    if ([2339, 2551].includes(code)) return { kind: 'property', name: `${quoted}` };
    if ([2353, 2561].includes(code)) return { kind: 'property', name: `${/'([^']+)' does not exist/.exec(text)?.[1]}` };
    if (code === 2741) return { kind: 'required', name: `${quoted}` };
    if ([2739, 2740].includes(code)) return { kind: 'required', name: text.slice(text.lastIndexOf(': ') + 2) };
    if ([2305, 2614, 2724].includes(code)) return { kind: 'export', name: `${/exported member (?:named )?'([^']+)'/.exec(text)?.[1]}` };
  }
  let last = messageText;
  while (typeof last !== 'string') last = last.next?.[0] ?? last.messageText;
  return { kind: 'other', name: last };
}

/** Tells a new error from an existing one in the same place. The text of other errors also changes when a type is only widened, so it is not compared. */
function errorKey(error: ts.DiagnosticWithLocation): string {
  const { kind, name } = causeOf(error);
  return JSON.stringify([error.start, kind, kind === 'other' ? '' : name]);
}

/** With types, also determines whether each use is actually type-checked. */
function findUsages(
  sources: readonly ts.SourceFile[],
  aliases: string[],
  remoteName: string,
  types?: { program: ts.Program; contract: Contract },
): Usage[] {
  const usages = new Map<string, Usage>();
  for (const source of sources) {
    const isChecked = (expose: string, call: ts.CallExpression | undefined) => {
      if (!types) return undefined;
      if (/\.[cm]?jsx?$/.test(source.fileName) && !types.program.getCompilerOptions().checkJs) return false;
      if (!types.contract.entries.has(expose)) return false;
      return !call || isTyped(types.program.getTypeChecker().getTypeAtLocation(call));
    };
    const visit = (node: ts.Node): void => {
      ts.forEachChild(node, visit);
      if (!ts.isStringLiteralLike(node)) return;
      const call = loadRemoteCall(node);
      if (!call && !isModuleSpecifier(node)) return;
      const expose = exposeKey(node.text, call ? [...aliases, remoteName] : aliases);
      if (expose === undefined) return;
      const location = locate(source, node.getStart());
      usages.set(`${source.fileName}:${location.line}:${expose}`, { ...location, expose, checked: isChecked(expose, call) });
    };
    visit(source);
  }
  return [...usages.values()];
}

function isModuleSpecifier(node: ts.StringLiteralLike): boolean {
  const { parent } = node;
  return (
    ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) ||
    (ts.isCallExpression(parent) &&
      (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(parent.expression) && parent.expression.text === 'require'))) ||
    (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
  );
}

function loadRemoteCall(node: ts.StringLiteralLike): ts.CallExpression | undefined {
  const call = node.parent;
  return ts.isCallExpression(call) && call.arguments[0] === node && isLoadRemote(call) ? call : undefined;
}

function isLoadRemote({ expression }: ts.CallExpression): boolean {
  const callee = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
  return ts.isIdentifier(callee) && callee.text === 'loadRemote';
}

function findComputedLoads(file: string, text: string): Location[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const found: Location[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isLoadRemote(node) && node.arguments[0] && !ts.isStringLiteralLike(node.arguments[0])) {
      found.push({ ...locate(source, node.getStart(source)), file: sourcePath(file) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** If T in Promise<T> is any/unknown, type checking is meaningless. */
function isTyped(promise: ts.Type): boolean {
  const [value] = (promise as ts.TypeReference).typeArguments ?? promise.aliasTypeArguments ?? [];
  return !!value && !(value.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
}

function locate(source: ts.SourceFile, start: number): Location {
  const from = source.getLineAndCharacterOfPosition(start);
  return { file: source.fileName, line: from.line + 1, column: from.character + 1 };
}
