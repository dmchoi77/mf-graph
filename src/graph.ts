import type { Breakage, Report, Usage } from './check.ts';
import type { AppIndex } from './worker.ts';

export interface GraphNode {
  id: string;
  name: string;
  /** UI 라이브러리와 빌드 도구. 예: ['React 19', 'Vite'] */
  stack: string[];
  /** changed는 기준 시점과 공개 타입이 달라졌는지 */
  exposes: { key: string; changed: boolean }[];
  /** workspace에 소스가 없어 사용처만 아는 remote. exposes에는 쓰고 있는 것만 있다. */
  isExternal: boolean;
  /** 정적으로 읽지 못해 그래프에서 빠졌을 수 있는 설정 */
  unreadable: string[];
}
/** from이 to를 remote로 쓴다. */
export interface GraphEdge {
  from: string;
  to: string;
  /** 설정에만 있고 쓰는 곳이 없으면 비어 있고, 아직 찾지 않았으면 undefined */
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
    .filter((app) => app.exposes.length || app.remotes.length || app.isExternal || app.unreadable.length)
    .map(({ dir, stack, exposes, isExternal, unreadable }): GraphNode => {
      const changed = new Set(reports.get(dir)?.exposes.filter((expose) => expose.changed).map(({ key }) => key));
      const used = new Set(edges.filter(({ to }) => to === dir).flatMap(({ usages }) => usages?.map(({ expose }) => expose) ?? []));
      const keys = isExternal ? [...used].sort() : exposes;
      return { id: dir, name: names.get(dir)!, stack, exposes: keys.map((key) => ({ key, changed: changed.has(key) })), isExternal, unreadable };
    });
  return { nodes, edges };
}

export interface Overview {
  /** 공개 타입이 바뀐 expose와 그것을 쓰는 앱 */
  changed: { id: string; key: string; hosts: string[]; usages: number }[];
  /** 사용처가 많은 순서로 나열한 remote */
  impact: { id: string; hosts: number; usages: number }[];
  /** 사용처를 찾지 못한 expose. 아직 찾는 중인 remote는 뺀다. */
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

/** 화면에 보여줄 이름. 이름이 겹치는 앱은 폴더로 구분한다. */
function labels(apps: readonly AppIndex[]): Map<string, string> {
  const paths = apps.filter(({ isExternal }) => !isExternal).map(({ dir }) => dir.split('/'));
  const shared = paths[0]?.findIndex((part, index) => paths.some((path) => path[index] !== part)) ?? 0;
  const isUnique = (name: string) => apps.filter((app) => app.name === name).length === 1;
  return new Map(apps.map(({ dir, name, isExternal }) => [dir, isExternal || isUnique(name) ? name : dir.split('/').slice(shared).join('/')]));
}

/** 쓰는 앱이 왼쪽, remote가 오른쪽에 오도록 나눈 열. 서로를 remote로 쓰면 먼저 방문한 앱이 왼쪽이다. */
export function layout({ nodes, edges }: Graph): string[][] {
  const targets = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.from === id).map(({ to }) => to)]));
  const sources = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.to === id).map(({ from }) => from)]));
  const column = new Map(nodes.map(({ id, exposes }) => [id, exposes.length ? 1 : 0]));

  // 방문을 마친 순서를 뒤집으면 쓰는 앱이 항상 먼저 온다. 순환을 만드는 연결은 무시한다.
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
  // 연결된 앱끼리 가까이 두어 선이 덜 교차하게 한다.
  for (let i = 1; i < filled.length; i++) {
    const row = new Map(filled.slice(0, i).flatMap((ids) => ids.map((id, index) => [id, index / ids.length] as const)));
    const center = (id: string) => {
      const rows = sources.get(id)!.flatMap((from) => row.get(from) ?? []);
      return rows.length ? rows.reduce((sum, value) => sum + value, 0) / rows.length : 1;
    };
    filled[i] = filled[i]!.toSorted((a, b) => center(a) - center(b));
  }
  return filled;
}
