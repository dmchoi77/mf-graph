import type { Breakage, Location, Report, Usage } from './check.ts';
import type { TypeChange } from './contract.ts';
import type { AppIndex } from './worker.ts';

export interface GraphNode {
  id: string;
  name: string;
  /** UI library and build tool, e.g. ['React 19', 'Vite'] */
  stack: string[];
  /** changed tells whether the public types differ from the base */
  exposes: { key: string; changed: boolean }[];
  /** How the public types of the changed exposes differ from the base */
  changes?: TypeChange[];
  /** A remote with no source in the workspace, so only its uses are known. exposes only has the ones in use. */
  isExternal: boolean;
  /** The other remotes whose changes altered the types of this one */
  causedBy?: string[];
  /** Config that could not be read statically, so the graph may be missing it */
  unreadable: string[];
  /** Calls of loadRemote whose remote is unknown because the name is not a string literal */
  computedLoads: Location[];
  /** Why issues with this remote may have been missed */
  unchecked?: string[];
}
/** from uses to as a remote. */
export interface GraphEdge {
  from: string;
  to: string;
  /** Empty if the remote is only in the config and never used, undefined if uses have not been searched yet */
  usages: Usage[] | undefined;
  breakages: Breakage[];
}
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export function buildGraph(apps: readonly AppIndex[], reports: ReadonlyMap<string, Report>): Graph {
  const edges = apps.flatMap((app) =>
    [...new Set(app.remotes.map(({ dir }) => dir))].map((to): GraphEdge => {
      const report = reports.get(to);
      const host = report?.hosts.find(({ dir }) => dir === app.dir);
      return { from: app.dir, to, usages: host?.usages ?? (report && []), breakages: host?.breakages ?? [] };
    }),
  );
  const names = labels(apps);
  const nodes = apps
    .filter((app) => app.exposes.length || app.remotes.length || app.isExternal || app.unreadable.length || app.computedLoads.length || edges.some(({ to }) => to === app.dir))
    .map(({ dir, stack, exposes, isExternal, unreadable, computedLoads }): GraphNode => {
      const changed = new Set(reports.get(dir)?.exposes.filter((expose) => expose.changed).map(({ key }) => key));
      const used = new Set(edges.filter(({ to }) => to === dir).flatMap(({ usages }) => usages?.map(({ expose }) => expose) ?? []));
      const keys = isExternal ? [...used].sort() : exposes;
      return { id: dir, name: names.get(dir)!, stack, exposes: keys.map((key) => ({ key, changed: changed.has(key) })), isExternal, unreadable, computedLoads, causedBy: reports.get(dir)?.causedBy, changes: reports.get(dir)?.changes, unchecked: reports.get(dir)?.unchecked };
    });
  return { nodes, edges };
}

/** What it means when no issues were found */
export function verdict({ nodes, edges }: Graph): 'noBreakage' | 'incomplete' | 'noUses' | 'nothingToCheck' {
  const remotes = new Set(nodes.filter(({ exposes, isExternal }) => exposes.length && !isExternal).map(({ id }) => id));
  if (remotes.size && edges.every(({ to, usages }) => !remotes.has(to) || usages?.length === 0)) return 'noUses';
  if (nodes.some(({ unreadable, unchecked, computedLoads }) => unreadable.length || unchecked?.length || (remotes.size && computedLoads.length))) return 'incomplete';
  return remotes.size ? 'noBreakage' : 'nothingToCheck';
}

export interface Overview {
  /** Exposes whose public types changed, and the apps that use them */
  changed: { id: string; key: string; hosts: string[]; usages: number }[];
  /** Remotes, most used first */
  impact: { id: string; hosts: number; usages: number }[];
  /** Exposes with no uses found. Remotes still being searched are left out. */
  unused: { id: string; keys: string[] }[];
}

export function overview({ nodes, edges }: Graph): Overview {
  const result: Overview = { changed: [], impact: [], unused: [] };
  for (const { id, exposes, isExternal } of nodes) {
    const incoming = edges.filter(({ to }) => to === id);
    const usagesOf = (key: string) => incoming.flatMap(({ from, usages }) => (usages ?? []).filter(({ expose }) => expose === key).map(() => from));
    for (const { key, changed } of exposes) {
      if (changed) result.changed.push({ id, key, hosts: [...new Set(usagesOf(key))], usages: usagesOf(key).length });
    }
    const using = incoming.filter(({ usages }) => usages?.length);
    if (using.length) result.impact.push({ id, hosts: using.length, usages: using.reduce((total, { usages }) => total + usages!.length, 0) });
    const keys = exposes.filter(({ key }) => !usagesOf(key).length).map(({ key }) => key);
    if (keys.length && !isExternal && incoming.every(({ usages }) => usages)) result.unused.push({ id, keys });
  }
  result.impact.sort((a, b) => b.usages - a.usages || b.hosts - a.hosts);
  return result;
}

/** Apps that may be affected through the apps that use this remote, without those that use it directly. via is the last app in between. */
export function indirectHosts({ edges }: Graph, id: string): { id: string; via: string }[] {
  const hostsOf = (remote: string) => edges.filter(({ to, usages }) => to === remote && usages?.length).map(({ from }) => from);
  const direct = hostsOf(id);
  const seen = new Set([id, ...edges.filter(({ to }) => to === id).map(({ from }) => from)]);
  const found = direct.map((host) => ({ id: host, via: id }));
  for (const { id: via } of found) {
    for (const host of hostsOf(via)) {
      if (seen.has(host)) continue;
      seen.add(host);
      found.push({ id: host, via });
    }
  }
  return found.slice(direct.length);
}

/** Apps whose name or exposes contain the query */
export function search({ nodes }: Graph, query: string): Set<string> {
  const wanted = query.trim().toLowerCase();
  const found = nodes.filter(({ name, exposes }) => wanted && [name, ...exposes.map(({ key }) => key)].some((label) => label.toLowerCase().includes(wanted)));
  return new Set(found.map(({ id }) => id));
}

/** Names to show. Apps with the same name are told apart by folder. */
function labels(apps: readonly AppIndex[]): Map<string, string> {
  const paths = apps.filter(({ isExternal }) => !isExternal).map(({ dir }) => dir.split('/'));
  const shared = paths[0]?.findIndex((part, index) => paths.some((path) => path[index] !== part)) ?? 0;
  const isUnique = (name: string) => apps.filter((app) => app.name === name).length === 1;
  return new Map(apps.map(({ dir, name, isExternal }) => [dir, isExternal || isUnique(name) ? name : dir.split('/').slice(shared).join('/')]));
}

/** Columns with the using apps on the left and remotes on the right. If apps use each other as remotes, the one visited first goes left. */
export function layout({ nodes, edges }: Graph): string[][] {
  const targets = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.from === id).map(({ to }) => to)]));
  const sources = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.to === id).map(({ from }) => from)]));
  // An app that has exposes but is used by no one, and only uses remotes itself, counts as a host.
  const column = new Map(nodes.map(({ id, exposes }) => [id, sources.get(id)!.length || (exposes.length && !targets.get(id)!.length) ? 1 : 0]));

  // In reverse order of finished visits, a using app always comes first. Connections that form a cycle are ignored.
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const cyclic = new Set<string>();
  const visit = (id: string) => {
    state.set(id, 'visiting');
    for (const to of targets.get(id)!) {
      if (state.get(to) === 'visiting') cyclic.add(`${id}\0${to}`);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 'done');
    order.unshift(id);
  };
  const spread = (id: string) => targets.get(id)!.length - sources.get(id)!.length;
  const roots = nodes.toSorted((a, b) => column.get(a.id)! - column.get(b.id)! || spread(b.id) - spread(a.id));
  for (const { id } of roots) if (!state.has(id)) visit(id);
  for (const id of order) {
    for (const to of targets.get(id)!) {
      if (!cyclic.has(`${id}\0${to}`)) column.set(to, Math.max(column.get(to)!, column.get(id)! + 1));
    }
  }

  const columns: string[][] = [];
  for (const { id } of nodes) (columns[column.get(id)!] ??= []).push(id);
  const filled = columns.filter((ids) => ids?.length);
  // Group apps that are connected to each other. Larger groups go on top.
  const group = new Map<string, string[]>();
  for (const { id } of nodes) {
    if (group.has(id)) continue;
    const members = [id];
    for (const member of members) {
      group.set(member, members);
      for (const next of [...targets.get(member)!, ...sources.get(member)!]) if (!members.includes(next)) members.push(next);
    }
  }
  const groups = [...new Set(group.values())].sort((a, b) => b.length - a.length);
  // Within a group, sort several times by the average position of connected apps so that fewer lines cross.
  for (let pass = 0; pass < 4; pass++) {
    for (const index of filled.length > 1 ? [...filled.keys(), ...[...filled.keys()].reverse()] : []) {
      const row = new Map(filled.flatMap((ids, other) => (other === index ? [] : ids.map((id, at) => [id, at / ids.length] as const))));
      const center = new Map(filled[index]!.map((id, at) => [id, mean([...sources.get(id)!, ...targets.get(id)!].flatMap((other) => row.get(other) ?? [])) ?? at / filled[index]!.length]));
      filled[index] = filled[index]!.toSorted((a, b) => groups.indexOf(group.get(a)!) - groups.indexOf(group.get(b)!) || center.get(a)! - center.get(b)!);
    }
  }
  return filled;
}

const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined);

/** Vertical positions: the longest column is filled from the top, and the other apps keep their order and sit close to the middle of the apps they connect to */
export function rowsOf(columns: readonly string[][], { edges }: Graph): Map<string, number> {
  const count = Math.max(0, ...columns.map((ids) => ids.length));
  const longest = columns.findIndex((ids) => ids.length === count);
  const rows = new Map<string, number>();
  const nearest = [...columns.keys()].sort((a, b) => Math.abs(a - longest) - Math.abs(b - longest));
  for (const ids of nearest.map((index) => columns[index]!)) {
    // The wanted position minus the index. Apps that would overlap are merged into one block placed at their average.
    const blocks: { shift: number; size: number }[] = [];
    for (const [index, id] of ids.entries()) {
      const wanted = mean(edges.flatMap(({ from, to }) => (from === id ? rows.get(to) : to === id ? rows.get(from) : undefined) ?? []));
      let block = { shift: ids.length === count ? 0 : wanted === undefined ? (blocks.at(-1)?.shift ?? 0) : wanted - index, size: 1 };
      while (blocks.length && blocks.at(-1)!.shift >= block.shift) {
        const last = blocks.pop()!;
        block = { shift: (last.shift * last.size + block.shift * block.size) / (last.size + block.size), size: last.size + block.size };
      }
      blocks.push(block);
    }
    const shifts = blocks.flatMap(({ shift, size }) => Array<number>(size).fill(shift));
    for (const [index, id] of ids.entries()) rows.set(id, index + Math.min(count - ids.length, Math.max(0, shifts[index]!)));
  }
  return rows;
}
